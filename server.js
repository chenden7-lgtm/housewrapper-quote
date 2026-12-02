require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { db, initDatabase, generateRecordNo, generateDepositNo } = require('./db');
const { generateWarrantyPDF } = require('./pdf-service');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// In-memory session cache backed by database `sessions` table (survives restarts!)
const activeSessions = new Map();

// Helper to authenticate requests
async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : req.query.token;

    if (!token) {
      return res.status(401).json({ success: false, message: '尚未登入或登入已過期，請重新登入' });
    }

    let sessionUser = activeSessions.get(token);
    if (!sessionUser) {
      const row = await db.queryOne('SELECT * FROM sessions WHERE token = ?', [token]);
      if (row) {
        sessionUser = {
          id: row.user_id,
          username: row.username,
          displayName: row.display_name,
          role: row.role
        };
        activeSessions.set(token, sessionUser);
      }
    }

    if (!sessionUser) {
      return res.status(401).json({ success: false, message: '尚未登入或登入已過期，請重新登入' });
    }

    req.user = sessionUser;
    next();
  } catch (err) {
    console.error('Auth middleware error:', err);
    res.status(500).json({ success: false, message: '身分驗證失敗：' + err.message });
  }
}

// --------------------------------------------------------------------------
// Health Check API (verifies PostgreSQL vs SQLite connection)
// --------------------------------------------------------------------------
app.get('/api/health', async (req, res) => {
  try {
    await db.queryOne('SELECT 1 as ok');
    res.json({
      success: true,
      database: db.isPostgres ? 'postgresql' : 'sqlite',
      persistent: db.isPostgres,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      database: db.isPostgres ? 'postgresql' : 'sqlite',
      error: err.message
    });
  }
});

// --------------------------------------------------------------------------
// Auth APIs
// --------------------------------------------------------------------------
app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ success: false, message: '請輸入帳號與密碼' });
    }

    const user = await db.queryOne('SELECT * FROM users WHERE username = ?', [username]);
    if (!user || user.password !== password) {
      return res.status(401).json({ success: false, message: '帳號或密碼不正確' });
    }

    const token = crypto.randomBytes(32).toString('hex');
    const sessionUser = {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      role: user.role
    };
    activeSessions.set(token, sessionUser);

    await db.execute(
      `INSERT INTO sessions (token, user_id, username, display_name, role, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [token, user.id, user.username, user.display_name, user.role, new Date().toISOString()]
    );

    res.json({
      success: true,
      token,
      user: sessionUser
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ success: false, message: '登入失敗：' + err.message });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7) : null;
    if (token) {
      activeSessions.delete(token);
      await db.execute('DELETE FROM sessions WHERE token = ?', [token]);
    }
    res.json({ success: true, message: '已成功登出' });
  } catch (err) {
    res.json({ success: true, message: '已成功登出' });
  }
});

app.get('/api/auth/me', authenticate, async (req, res) => {
  try {
    const settingsRows = await db.queryAll('SELECT key, value FROM settings');
    const settings = {};
    for (const s of settingsRows) {
      settings[s.key] = s.value;
    }

    res.json({
      success: true,
      user: req.user,
      settings
    });
  } catch (err) {
    res.status(500).json({ success: false, message: '取得使用者資訊失敗：' + err.message });
  }
});

app.post('/api/auth/change-password', authenticate, async (req, res) => {
  try {
    const { oldPassword, newPassword } = req.body;
    if (!newPassword || newPassword.length < 4) {
      return res.status(400).json({ success: false, message: '新密碼長度至少需 4 碼' });
    }

    const user = await db.queryOne('SELECT * FROM users WHERE id = ?', [req.user.id]);
    if (!user || user.password !== oldPassword) {
      return res.status(400).json({ success: false, message: '舊密碼驗證失敗' });
    }

    await db.execute('UPDATE users SET password = ? WHERE id = ?', [newPassword, req.user.id]);
    res.json({ success: true, message: '密碼已成功更新' });
  } catch (err) {
    res.status(500).json({ success: false, message: '更新密碼失敗：' + err.message });
  }
});

// --------------------------------------------------------------------------
// Catalog & Pricing APIs
// --------------------------------------------------------------------------
app.get('/api/catalog', authenticate, async (req, res) => {
  try {
    const categories = await db.queryAll('SELECT * FROM categories WHERE is_active = 1 ORDER BY sort_order ASC, id ASC');
    const parts = await db.queryAll('SELECT * FROM parts WHERE is_active = 1 ORDER BY sort_order ASC, id ASC');
    const materials = await db.queryAll('SELECT * FROM materials WHERE is_active = 1 ORDER BY sort_order ASC, id ASC');
    const priceRules = await db.queryAll('SELECT * FROM price_rules');
    const vehicles = await db.queryAll('SELECT * FROM vehicles WHERE is_active = 1 ORDER BY sort_order ASC, brand ASC, model ASC');

    const settingsRows = await db.queryAll('SELECT key, value FROM settings');
    const settings = {};
    for (const s of settingsRows) {
      settings[s.key] = s.value;
    }

    res.json({
      success: true,
      data: {
        categories,
        parts,
        materials,
        priceRules,
        vehicles,
        settings
      }
    });
  } catch (err) {
    console.error('Catalog error:', err);
    res.status(500).json({ success: false, message: '載入目錄資料失敗：' + err.message });
  }
});

// Settings APIs
app.get('/api/settings', authenticate, async (req, res) => {
  try {
    const settingsRows = await db.queryAll('SELECT key, value FROM settings');
    const settings = {};
    for (const s of settingsRows) {
      settings[s.key] = s.value;
    }
    res.json({ success: true, data: settings });
  } catch (err) {
    res.status(500).json({ success: false, message: '載入設定失敗：' + err.message });
  }
});

app.put('/api/settings', authenticate, async (req, res) => {
  try {
    const updates = req.body;
    for (const [key, value] of Object.entries(updates)) {
      await db.execute(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, String(value)]
      );
    }
    res.json({ success: true, message: '門市資訊與設定已儲存' });
  } catch (err) {
    res.status(500).json({ success: false, message: '儲存設定失敗：' + err.message });
  }
});

// Parts CRUD
app.post('/api/catalog/parts', authenticate, async (req, res) => {
  try {
    const { category_id, name, description, sort_order } = req.body;
    if (!category_id || !name) {
      return res.status(400).json({ success: false, message: '類別與部位名稱為必填' });
    }
    const result = await db.insert(
      `INSERT INTO parts (category_id, name, description, sort_order, is_active)
       VALUES (?, ?, ?, ?, 1)`,
      [category_id, name.trim(), description || '', sort_order || 0]
    );

    res.json({ success: true, id: result.id, message: '施工部位已新增' });
  } catch (err) {
    res.status(500).json({ success: false, message: '新增施工部位失敗：' + err.message });
  }
});

app.put('/api/catalog/parts/:id', authenticate, async (req, res) => {
  try {
    const id = req.params.id;
    const { category_id, name, description, sort_order, is_active } = req.body;
    await db.execute(
      `UPDATE parts
       SET category_id = COALESCE(?, category_id),
           name = COALESCE(?, name),
           description = COALESCE(?, description),
           sort_order = COALESCE(?, sort_order),
           is_active = COALESCE(?, is_active)
       WHERE id = ?`,
      [category_id ?? null, name ?? null, description ?? null, sort_order ?? null, is_active ?? null, id]
    );

    res.json({ success: true, message: '施工部位已更新' });
  } catch (err) {
    res.status(500).json({ success: false, message: '更新施工部位失敗：' + err.message });
  }
});

app.delete('/api/catalog/parts/:id', authenticate, async (req, res) => {
  try {
    await db.execute('UPDATE parts SET is_active = 0 WHERE id = ?', [req.params.id]);
    res.json({ success: true, message: '施工部位已停用' });
  } catch (err) {
    res.status(500).json({ success: false, message: '停用施工部位失敗：' + err.message });
  }
});

// Materials CRUD
app.post('/api/catalog/materials', authenticate, async (req, res) => {
  try {
    const { category_id, brand, series, warranty_years, description, sort_order } = req.body;
    if (!category_id || !brand || !series) {
      return res.status(400).json({ success: false, message: '類別、品牌與系列名稱為必填' });
    }
    const result = await db.insert(
      `INSERT INTO materials (category_id, brand, series, warranty_years, description, sort_order, is_active)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
      [category_id, brand.trim(), series.trim(), warranty_years || 5, description || '', sort_order || 0]
    );

    res.json({ success: true, id: result.id, message: '膜料品牌已新增' });
  } catch (err) {
    res.status(500).json({ success: false, message: '新增膜料品牌失敗：' + err.message });
  }
});

app.put('/api/catalog/materials/:id', authenticate, async (req, res) => {
  try {
    const id = req.params.id;
    const { category_id, brand, series, warranty_years, description, sort_order, is_active } = req.body;
    await db.execute(
      `UPDATE materials
       SET category_id = COALESCE(?, category_id),
           brand = COALESCE(?, brand),
           series = COALESCE(?, series),
           warranty_years = COALESCE(?, warranty_years),
           description = COALESCE(?, description),
           sort_order = COALESCE(?, sort_order),
           is_active = COALESCE(?, is_active)
       WHERE id = ?`,
      [
        category_id ?? null,
        brand ?? null,
        series ?? null,
        warranty_years ?? null,
        description ?? null,
        sort_order ?? null,
        is_active ?? null,
        id
      ]
    );

    res.json({ success: true, message: '膜料品牌已更新' });
  } catch (err) {
    res.status(500).json({ success: false, message: '更新膜料品牌失敗：' + err.message });
  }
});

app.delete('/api/catalog/materials/:id', authenticate, async (req, res) => {
  try {
    await db.execute('UPDATE materials SET is_active = 0 WHERE id = ?', [req.params.id]);
    res.json({ success: true, message: '膜料品牌已停用' });
  } catch (err) {
    res.status(500).json({ success: false, message: '停用膜料品牌失敗：' + err.message });
  }
});

// Vehicles CRUD
app.post('/api/catalog/vehicles', authenticate, async (req, res) => {
  try {
    const { brand, model, size_class } = req.body;
    if (!brand || !model) {
      return res.status(400).json({ success: false, message: '汽車品牌與車型為必填' });
    }
    const result = await db.insert(
      `INSERT INTO vehicles (brand, model, size_class, is_active)
       VALUES (?, ?, ?, 1)`,
      [brand.trim(), model.trim(), size_class || 'M']
    );

    res.json({ success: true, id: result.id, message: '車型已新增' });
  } catch (err) {
    res.status(500).json({ success: false, message: '新增車型失敗：' + err.message });
  }
});

app.put('/api/catalog/vehicles/:id', authenticate, async (req, res) => {
  try {
    const id = req.params.id;
    const { brand, model, size_class, is_active } = req.body;
    await db.execute(
      `UPDATE vehicles
       SET brand = COALESCE(?, brand),
           model = COALESCE(?, model),
           size_class = COALESCE(?, size_class),
           is_active = COALESCE(?, is_active)
       WHERE id = ?`,
      [brand ?? null, model ?? null, size_class ?? null, is_active ?? null, id]
    );

    res.json({ success: true, message: '車型已更新' });
  } catch (err) {
    res.status(500).json({ success: false, message: '更新車型失敗：' + err.message });
  }
});

app.delete('/api/catalog/vehicles/:id', authenticate, async (req, res) => {
  try {
    await db.execute('UPDATE vehicles SET is_active = 0 WHERE id = ?', [req.params.id]);
    res.json({ success: true, message: '車型已刪除' });
  } catch (err) {
    res.status(500).json({ success: false, message: '刪除車型失敗：' + err.message });
  }
});

// Batch update Price Rules
app.post('/api/catalog/prices', authenticate, async (req, res) => {
  try {
    const { rules } = req.body;
    if (!Array.isArray(rules)) {
      return res.status(400).json({ success: false, message: '價格規則格式錯誤' });
    }

    for (const r of rules) {
      await db.execute(
        `INSERT INTO price_rules (part_id, material_id, size_class, price)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (part_id, material_id, size_class)
         DO UPDATE SET price = EXCLUDED.price`,
        [Number(r.part_id), Number(r.material_id), r.size_class, Math.round(Number(r.price) || 0)]
      );
    }

    res.json({ success: true, message: `已成功儲存 ${rules.length} 筆價格規則` });
  } catch (err) {
    res.status(500).json({ success: false, message: '儲存價格規則失敗：' + err.message });
  }
});

// --------------------------------------------------------------------------
// Quotes APIs
// --------------------------------------------------------------------------

// Helper to generate unique quote number: HW-YYYYMMDD-XXX
async function generateQuoteNumber(customDate) {
  let now = new Date();
  if (customDate) {
    const parsed = new Date(customDate.length === 10 ? customDate + 'T12:00:00' : customDate);
    if (!isNaN(parsed.getTime())) {
      now = parsed;
    }
  }
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const datePrefix = `HW-${yyyy}${mm}${dd}`;

  const existing = await db.queryOne(
    `SELECT quote_number FROM quotes
     WHERE quote_number LIKE ?
     ORDER BY id DESC LIMIT 1`,
    [`${datePrefix}%`]
  );

  let seq = 1;
  if (existing && existing.quote_number) {
    const parts = existing.quote_number.split('-');
    if (parts.length >= 3) {
      const lastSeq = parseInt(parts[2], 10);
      if (!isNaN(lastSeq)) {
        seq = lastSeq + 1;
      }
    }
  }

  return `${datePrefix}-${String(seq).padStart(3, '0')}`;
}

// List quotes with search and filters
app.get('/api/quotes', authenticate, async (req, res) => {
  try {
    const { search, startDate, endDate, status } = req.query;

    let query = 'SELECT * FROM quotes WHERE 1=1';
    const params = [];

    if (search && search.trim()) {
      const s = `%${search.trim().toLowerCase()}%`;
      query += ` AND (LOWER(quote_number) LIKE ? OR LOWER(customer_name) LIKE ? OR LOWER(customer_phone) LIKE ? OR LOWER(car_plate) LIKE ? OR LOWER(car_model) LIKE ?)`;
      params.push(s, s, s, s, s);
    }

    if (startDate) {
      query += ` AND substr(CAST(created_at AS TEXT), 1, 10) >= ?`;
      params.push(startDate.slice(0, 10));
    }

    if (endDate) {
      query += ` AND substr(CAST(created_at AS TEXT), 1, 10) <= ?`;
      params.push(endDate.slice(0, 10));
    }

    if (status && status !== 'all') {
      query += ` AND status = ?`;
      params.push(status);
    }

    query += ' ORDER BY created_at DESC, id DESC';

    const rows = await db.queryAll(query, params);
    const quotes = rows.map((r) => {
      let items = [];
      try {
        items = JSON.parse(r.items_json);
      } catch (e) {
        items = [];
      }
      return {
        ...r,
        items
      };
    });

    res.json({ success: true, data: quotes });
  } catch (err) {
    console.error('List quotes error:', err);
    res.status(500).json({ success: false, message: '載入報價單列表失敗：' + err.message });
  }
});

// Get single quote by ID + version history
app.get('/api/quotes/:id', authenticate, async (req, res) => {
  try {
    const quote = await db.queryOne('SELECT * FROM quotes WHERE id = ?', [req.params.id]);
    if (!quote) {
      return res.status(404).json({ success: false, message: '找不到此報價單' });
    }

    let items = [];
    try {
      items = JSON.parse(quote.items_json);
    } catch (e) {
      items = [];
    }

    const baseNumber = quote.quote_number.replace(/-v\d+$/, '');
    const versions = await db.queryAll(
      `SELECT id, quote_number, version, total_price, status, created_at
       FROM quotes
       WHERE quote_number = ? OR quote_number LIKE ?
       ORDER BY version ASC, id ASC`,
      [baseNumber, `${baseNumber}-v%`]
    );

    res.json({
      success: true,
      data: {
        ...quote,
        items,
        versions
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: '讀取報價單失敗：' + err.message });
  }
});

// Create new quotation
app.post('/api/quotes', authenticate, async (req, res) => {
  try {
    const {
      customer_name,
      customer_phone,
      car_plate,
      car_brand,
      car_model,
      car_size,
      items,
      subtotal,
      discount_type,
      discount_value,
      discount_amount,
      discount_note,
      total_price,
      created_at,
      valid_date,
      notes,
      status
    } = req.body;

    if (!customer_name || !customer_phone || !car_plate) {
      return res.status(400).json({ success: false, message: '客戶姓名、電話與車牌為必填' });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: '報價單必須包含至少一項施工項目' });
    }

    const quote_number = await generateQuoteNumber(created_at);
    const issueDateStr = created_at
      ? created_at.slice(0, 10) + ' ' + new Date().toTimeString().slice(0, 8)
      : new Date().toISOString();

    const result = await db.insert(
      `INSERT INTO quotes (
        quote_number, version, parent_quote_id, customer_name, customer_phone, car_plate,
        car_brand, car_model, car_size, items_json, subtotal, discount_type, discount_value,
        discount_amount, discount_note, total_price, valid_date, notes, status, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        quote_number,
        1,
        null,
        customer_name.trim(),
        customer_phone.trim(),
        car_plate.trim().toUpperCase(),
        car_brand || '',
        car_model || '',
        car_size || 'M',
        JSON.stringify(items),
        Number(subtotal) || 0,
        discount_type || 'none',
        Number(discount_value) || 0,
        Number(discount_amount) || 0,
        discount_note || '',
        Number(total_price) || 0,
        valid_date || new Date().toISOString().slice(0, 10),
        notes || '',
        status || 'issued',
        req.user.displayName || '好室多膜',
        issueDateStr,
        new Date().toISOString()
      ]
    );

    const newQuote = await db.queryOne('SELECT * FROM quotes WHERE id = ?', [result.id]);
    newQuote.items = items;

    res.json({
      success: true,
      data: newQuote,
      message: `報價單 ${quote_number} 已成功開立並保存！`
    });
  } catch (err) {
    console.error('Create quote error:', err);
    res.status(500).json({ success: false, message: '建立報價單失敗：' + err.message });
  }
});

// Revise and create new version (Preserve original history!)
app.post('/api/quotes/:id/version', authenticate, async (req, res) => {
  try {
    const original = await db.queryOne('SELECT * FROM quotes WHERE id = ?', [req.params.id]);
    if (!original) {
      return res.status(404).json({ success: false, message: '找不到原始報價單' });
    }

    const {
      customer_name,
      customer_phone,
      car_plate,
      car_brand,
      car_model,
      car_size,
      items,
      subtotal,
      discount_type,
      discount_value,
      discount_amount,
      discount_note,
      total_price,
      created_at,
      valid_date,
      notes,
      status
    } = req.body;

    const baseNumber = original.quote_number.replace(/-v\d+$/, '');
    const existingVersions = await db.queryOne(
      `SELECT max(version) as max_version FROM quotes
       WHERE quote_number = ? OR quote_number LIKE ?`,
      [baseNumber, `${baseNumber}-v%`]
    );

    const nextVersion = (Number(existingVersions?.max_version) || original.version || 1) + 1;
    const newQuoteNumber = `${baseNumber}-v${nextVersion}`;
    const issueDateStr = created_at
      ? created_at.slice(0, 10) + ' ' + new Date().toTimeString().slice(0, 8)
      : original.created_at || new Date().toISOString();

    const result = await db.insert(
      `INSERT INTO quotes (
        quote_number, version, parent_quote_id, customer_name, customer_phone, car_plate,
        car_brand, car_model, car_size, items_json, subtotal, discount_type, discount_value,
        discount_amount, discount_note, total_price, valid_date, notes, status, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newQuoteNumber,
        nextVersion,
        original.id,
        customer_name ? customer_name.trim() : original.customer_name,
        customer_phone ? customer_phone.trim() : original.customer_phone,
        car_plate ? car_plate.trim().toUpperCase() : original.car_plate,
        car_brand !== undefined ? car_brand : original.car_brand,
        car_model !== undefined ? car_model : original.car_model,
        car_size || original.car_size,
        JSON.stringify(items || JSON.parse(original.items_json)),
        subtotal !== undefined ? Number(subtotal) : original.subtotal,
        discount_type || original.discount_type,
        discount_value !== undefined ? Number(discount_value) : original.discount_value,
        discount_amount !== undefined ? Number(discount_amount) : original.discount_amount,
        discount_note !== undefined ? discount_note : original.discount_note,
        total_price !== undefined ? Number(total_price) : original.total_price,
        valid_date || original.valid_date,
        notes !== undefined ? notes : original.notes,
        status || 'issued',
        req.user.displayName || '好室多膜',
        issueDateStr,
        new Date().toISOString()
      ]
    );

    const newQuote = await db.queryOne('SELECT * FROM quotes WHERE id = ?', [result.id]);
    newQuote.items = items;

    res.json({
      success: true,
      data: newQuote,
      message: `已建立新修訂版本：${newQuoteNumber}（原始紀錄 v${original.version} 完整保留）`
    });
  } catch (err) {
    console.error('Revise quote error:', err);
    res.status(500).json({ success: false, message: '建立修訂版本失敗：' + err.message });
  }
});

// Update Quote Status
app.patch('/api/quotes/:id/status', authenticate, async (req, res) => {
  try {
    const { status } = req.body;
    if (!['draft', 'issued', 'accepted', 'completed', 'cancelled'].includes(status)) {
      return res.status(400).json({ success: false, message: '無效的狀態值' });
    }

    await db.execute('UPDATE quotes SET status = ?, updated_at = ? WHERE id = ?', [
      status,
      new Date().toISOString(),
      req.params.id
    ]);
    res.json({ success: true, message: '狀態已更新' });
  } catch (err) {
    res.status(500).json({ success: false, message: '更新狀態失敗：' + err.message });
  }
});

// --------------------------------------------------------------------------
// Backup & Export APIs
// --------------------------------------------------------------------------
app.get('/api/backup/export', authenticate, async (req, res) => {
  try {
    const settings = await db.queryAll('SELECT * FROM settings');
    const categories = await db.queryAll('SELECT * FROM categories');
    const parts = await db.queryAll('SELECT * FROM parts');
    const materials = await db.queryAll('SELECT * FROM materials');
    const priceRules = await db.queryAll('SELECT * FROM price_rules');
    const vehicles = await db.queryAll('SELECT * FROM vehicles');
    const quotes = await db.queryAll('SELECT * FROM quotes');
    const warrantyRecords = await db.queryAll('SELECT * FROM warranty_records');
    const recordLogs = await db.queryAll('SELECT * FROM record_logs');
    const presetOptions = await db.queryAll('SELECT * FROM preset_options');
    const depositReceipts = await db.queryAll('SELECT * FROM deposit_receipts');

    const backupData = {
      version: '1.0.0',
      exported_at: new Date().toISOString(),
      store: 'Housewrapper 好室多膜',
      data: {
        settings,
        categories,
        parts,
        materials,
        priceRules,
        vehicles,
        quotes,
        warrantyRecords,
        recordLogs,
        presetOptions,
        depositReceipts
      }
    };

    const filename = `housewrapper_backup_${new Date().toISOString().slice(0, 10)}.json`;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(JSON.stringify(backupData, null, 2));
  } catch (err) {
    console.error('Export error:', err);
    res.status(500).json({ success: false, message: '匯出備份失敗：' + err.message });
  }
});

// Export CSV for Excel
app.get('/api/backup/quotes-csv', authenticate, async (req, res) => {
  try {
    const quotes = await db.queryAll('SELECT * FROM quotes ORDER BY created_at DESC');

    let csv = '\uFEFF報價單號,版本,開單日期,客戶姓名,聯絡電話,車牌號碼,汽車廠牌,車型,尺寸級距,施工項目數,施工小計,折扣折讓,最終總金額,有效期限,狀態,開單人員\n';

    for (const q of quotes) {
      let itemCount = 0;
      try {
        itemCount = JSON.parse(q.items_json).length;
      } catch (e) {}

      const statusMap = {
        issued: '已開立',
        accepted: '已成交',
        draft: '草稿',
        completed: '已完工',
        cancelled: '已作廢'
      };

      const createdDate = String(q.created_at || '').slice(0, 10);
      const row = [
        `"${q.quote_number}"`,
        `"v${q.version}"`,
        `"${createdDate}"`,
        `"${(q.customer_name || '').replace(/"/g, '""')}"`,
        `"${q.customer_phone}"`,
        `"${q.car_plate}"`,
        `"${(q.car_brand || '').replace(/"/g, '""')}"`,
        `"${(q.car_model || '').replace(/"/g, '""')}"`,
        `"${q.car_size}"`,
        itemCount,
        q.subtotal,
        q.discount_amount,
        q.total_price,
        `"${q.valid_date}"`,
        `"${statusMap[q.status] || q.status}"`,
        `"${q.created_by}"`
      ];
      csv += row.join(',') + '\n';
    }

    const filename = `housewrapper_quotes_${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (err) {
    res.status(500).json({ success: false, message: '匯出 CSV 失敗：' + err.message });
  }
});

// Import / Restore Database
app.post('/api/backup/import', authenticate, async (req, res) => {
  const { data } = req.body;
  if (!data || !data.quotes) {
    return res.status(400).json({ success: false, message: '匯入檔案格式錯誤' });
  }

  try {
    if (Array.isArray(data.settings)) {
      for (const s of data.settings) {
        await db.execute(
          `INSERT INTO settings (key, value) VALUES (?, ?)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [s.key, s.value]
        );
      }
    }
    if (Array.isArray(data.parts)) {
      for (const p of data.parts) {
        await db.execute(
          `INSERT INTO parts (id, category_id, name, description, sort_order, is_active)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             category_id = EXCLUDED.category_id,
             name = EXCLUDED.name,
             description = EXCLUDED.description,
             sort_order = EXCLUDED.sort_order,
             is_active = EXCLUDED.is_active`,
          [p.id, p.category_id, p.name, p.description || '', p.sort_order || 0, p.is_active ?? 1]
        );
      }
    }
    if (Array.isArray(data.materials)) {
      for (const m of data.materials) {
        await db.execute(
          `INSERT INTO materials (id, category_id, brand, series, warranty_years, description, sort_order, is_active)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             category_id = EXCLUDED.category_id,
             brand = EXCLUDED.brand,
             series = EXCLUDED.series,
             warranty_years = EXCLUDED.warranty_years,
             description = EXCLUDED.description,
             sort_order = EXCLUDED.sort_order,
             is_active = EXCLUDED.is_active`,
          [m.id, m.category_id, m.brand, m.series, m.warranty_years || 5, m.description || '', m.sort_order || 0, m.is_active ?? 1]
        );
      }
    }
    if (Array.isArray(data.priceRules)) {
      for (const r of data.priceRules) {
        await db.execute(
          `INSERT INTO price_rules (part_id, material_id, size_class, price)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(part_id, material_id, size_class) DO UPDATE SET price = EXCLUDED.price`,
          [r.part_id, r.material_id, r.size_class, r.price]
        );
      }
    }
    if (Array.isArray(data.vehicles)) {
      for (const v of data.vehicles) {
        await db.execute(
          `INSERT INTO vehicles (id, brand, model, size_class, sort_order, is_active)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             brand = EXCLUDED.brand,
             model = EXCLUDED.model,
             size_class = EXCLUDED.size_class,
             sort_order = EXCLUDED.sort_order,
             is_active = EXCLUDED.is_active`,
          [v.id, v.brand, v.model, v.size_class, v.sort_order || 0, v.is_active ?? 1]
        );
      }
    }
    if (Array.isArray(data.quotes)) {
      for (const q of data.quotes) {
        await db.execute(
          `INSERT INTO quotes (
            id, quote_number, version, parent_quote_id, customer_name, customer_phone,
            car_plate, car_brand, car_model, car_size, items_json, subtotal, discount_type,
            discount_value, discount_amount, discount_note, total_price, valid_date,
            notes, status, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            quote_number = EXCLUDED.quote_number,
            version = EXCLUDED.version,
            customer_name = EXCLUDED.customer_name,
            customer_phone = EXCLUDED.customer_phone,
            car_plate = EXCLUDED.car_plate,
            car_brand = EXCLUDED.car_brand,
            car_model = EXCLUDED.car_model,
            car_size = EXCLUDED.car_size,
            items_json = EXCLUDED.items_json,
            subtotal = EXCLUDED.subtotal,
            discount_type = EXCLUDED.discount_type,
            discount_value = EXCLUDED.discount_value,
            discount_amount = EXCLUDED.discount_amount,
            discount_note = EXCLUDED.discount_note,
            total_price = EXCLUDED.total_price,
            valid_date = EXCLUDED.valid_date,
            notes = EXCLUDED.notes,
            status = EXCLUDED.status`,
          [
            q.id, q.quote_number, q.version || 1, q.parent_quote_id, q.customer_name, q.customer_phone,
            q.car_plate, q.car_brand, q.car_model, q.car_size, q.items_json, q.subtotal,
            q.discount_type, q.discount_value, q.discount_amount, q.discount_note, q.total_price,
            q.valid_date, q.notes, q.status, q.created_by, q.created_at, q.updated_at
          ]
        );
      }
    }
    if (Array.isArray(data.warrantyRecords)) {
      for (const w of data.warrantyRecords) {
        await db.execute(
          `INSERT INTO warranty_records (
            id, record_no, quote_id, customer_name, customer_phone, car_model, completion_date,
            license_plate, original_color, service_brand, service_model, notes,
            template_version, created_by, created_at, updated_by, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            record_no = EXCLUDED.record_no,
            quote_id = EXCLUDED.quote_id,
            customer_name = EXCLUDED.customer_name,
            customer_phone = EXCLUDED.customer_phone,
            car_model = EXCLUDED.car_model,
            completion_date = EXCLUDED.completion_date,
            license_plate = EXCLUDED.license_plate,
            original_color = EXCLUDED.original_color,
            service_brand = EXCLUDED.service_brand,
            service_model = EXCLUDED.service_model,
            notes = EXCLUDED.notes,
            template_version = EXCLUDED.template_version,
            updated_by = EXCLUDED.updated_by,
            updated_at = EXCLUDED.updated_at`,
          [
            w.id, w.record_no, w.quote_id || null, w.customer_name, w.customer_phone, w.car_model,
            w.completion_date, w.license_plate, w.original_color, w.service_brand, w.service_model,
            w.notes || '', w.template_version || 'v1.0', w.created_by, w.created_at, w.updated_by, w.updated_at
          ]
        );
      }
    }
    if (Array.isArray(data.depositReceipts)) {
      for (const d of data.depositReceipts) {
        await db.execute(
          `INSERT INTO deposit_receipts (
            id, receipt_no, quote_id, customer_name, customer_phone, car_plate, car_model,
            deposit_amount, payment_method, transfer_last5, receipt_date, appointment_date,
            service_item, notes, terms_text, created_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            receipt_no = EXCLUDED.receipt_no,
            quote_id = EXCLUDED.quote_id,
            customer_name = EXCLUDED.customer_name,
            customer_phone = EXCLUDED.customer_phone,
            car_plate = EXCLUDED.car_plate,
            car_model = EXCLUDED.car_model,
            deposit_amount = EXCLUDED.deposit_amount,
            payment_method = EXCLUDED.payment_method,
            transfer_last5 = EXCLUDED.transfer_last5,
            receipt_date = EXCLUDED.receipt_date,
            appointment_date = EXCLUDED.appointment_date,
            service_item = EXCLUDED.service_item,
            notes = EXCLUDED.notes,
            terms_text = EXCLUDED.terms_text,
            updated_at = EXCLUDED.updated_at`,
          [
            d.id, d.receipt_no, d.quote_id || null, d.customer_name, d.customer_phone,
            d.car_plate || '', d.car_model || '', d.deposit_amount, d.payment_method || '現金',
            d.transfer_last5 || '', d.receipt_date, d.appointment_date || '', d.service_item || '',
            d.notes || '', d.terms_text || '', d.created_by, d.created_at, d.updated_at
          ]
        );
      }
    }

    await db.syncSequences();
    res.json({ success: true, message: '資料庫還原成功！' });
  } catch (err) {
    console.error('Import error:', err);
    res.status(500).json({ success: false, message: '還原失敗：' + err.message });
  }
});

// --------------------------------------------------------------------------
// Warranty Presets APIs
// --------------------------------------------------------------------------
app.get('/api/warranty/presets', authenticate, async (req, res) => {
  try {
    const brands = await db.queryAll("SELECT * FROM preset_options WHERE type = 'brand' ORDER BY sort_order ASC, id ASC");
    const models = await db.queryAll("SELECT * FROM preset_options WHERE type = 'model' ORDER BY sort_order ASC, id ASC");
    res.json({ success: true, brands, models });
  } catch (err) {
    res.status(500).json({ success: false, message: '載入常用選項失敗：' + err.message });
  }
});

app.post('/api/warranty/presets', authenticate, async (req, res) => {
  try {
    const { type, name } = req.body;
    if (!type || !name || !['brand', 'model'].includes(type)) {
      return res.status(400).json({ success: false, message: '類型與名稱為必填項目' });
    }

    const maxOrderRow = await db.queryOne('SELECT MAX(sort_order) as max_order FROM preset_options WHERE type = ?', [type]);
    const nextOrder = (Number(maxOrderRow?.max_order) || 0) + 1;

    const result = await db.insert('INSERT INTO preset_options (type, name, sort_order) VALUES (?, ?, ?)', [
      type,
      name.trim(),
      nextOrder
    ]);

    res.json({ success: true, id: result.id, type, name: name.trim() });
  } catch (err) {
    res.status(500).json({ success: false, message: '新增常用選項失敗：' + err.message });
  }
});

app.delete('/api/warranty/presets/:id', authenticate, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    await db.execute('DELETE FROM preset_options WHERE id = ?', [id]);
    res.json({ success: true, message: '已成功刪除選項' });
  } catch (err) {
    res.status(500).json({ success: false, message: '刪除常用選項失敗：' + err.message });
  }
});

// --------------------------------------------------------------------------
// Warranty Records APIs
// --------------------------------------------------------------------------
app.get('/api/warranty/records', authenticate, async (req, res) => {
  try {
    const { q } = req.query;
    let sql = 'SELECT * FROM warranty_records';
    const params = [];

    if (q && q.trim()) {
      const searchTerm = `%${q.trim().toLowerCase()}%`;
      sql += ` WHERE (LOWER(license_plate) LIKE ? OR LOWER(customer_name) LIKE ? OR LOWER(customer_phone) LIKE ? OR LOWER(car_model) LIKE ?)`;
      params.push(searchTerm, searchTerm, searchTerm, searchTerm);
    }

    sql += ' ORDER BY id DESC';

    const records = await db.queryAll(sql, params);
    res.json({ success: true, count: records.length, records });
  } catch (err) {
    console.error('List warranty records error:', err);
    res.status(500).json({ success: false, message: '載入保固卡紀錄失敗：' + err.message });
  }
});

app.get('/api/warranty/records/:id', authenticate, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const record = await db.queryOne('SELECT * FROM warranty_records WHERE id = ?', [id]);

    if (!record) {
      return res.status(404).json({ success: false, message: '找不到此保固卡紀錄' });
    }

    const logs = await db.queryAll('SELECT * FROM record_logs WHERE record_id = ? ORDER BY id DESC', [id]);
    res.json({ success: true, record, logs });
  } catch (err) {
    res.status(500).json({ success: false, message: '讀取保固卡紀錄失敗：' + err.message });
  }
});

app.post('/api/warranty/records', authenticate, async (req, res) => {
  try {
    const {
      quote_id,
      customer_name,
      customer_phone,
      car_model,
      completion_date,
      license_plate,
      original_color,
      service_brand,
      service_model,
      notes
    } = req.body;

    if (!customer_name || !license_plate) {
      return res.status(400).json({ success: false, message: '車主姓名與車牌為必填欄位' });
    }

    const record_no = await generateRecordNo();
    const now = new Date().toISOString();
    const formattedPlate = (license_plate || '').toUpperCase().trim();
    const operator = req.user?.displayName || req.user?.username || '門市人員';

    const result = await db.insert(
      `INSERT INTO warranty_records (
        record_no, quote_id, customer_name, customer_phone, car_model, completion_date,
        license_plate, original_color, service_brand, service_model, notes,
        template_version, created_by, created_at, updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record_no,
        quote_id ? parseInt(quote_id, 10) : null,
        customer_name.trim(),
        (customer_phone || '').trim(),
        (car_model || '').trim(),
        (completion_date || '').trim() || now.slice(0, 10),
        formattedPlate,
        (original_color || '').trim(),
        (service_brand || '').trim(),
        (service_model || '').trim(),
        (notes || '').trim(),
        'v1.0',
        operator,
        now,
        operator,
        now
      ]
    );

    const newRecordId = result.id;

    await db.execute(
      `INSERT INTO record_logs (record_id, action, changed_by, changed_at, changes_json)
       VALUES (?, ?, ?, ?, ?)`,
      [newRecordId, 'CREATE', operator, now, JSON.stringify({ summary: '建立保固卡' })]
    );

    const createdRecord = await db.queryOne('SELECT * FROM warranty_records WHERE id = ?', [newRecordId]);

    res.json({ success: true, message: '保固卡已成功建立並儲存', record: createdRecord });
  } catch (err) {
    console.error('Error creating warranty record:', err);
    res.status(500).json({ success: false, message: '建立保固卡失敗：' + err.message });
  }
});

app.put('/api/warranty/records/:id', authenticate, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const oldRecord = await db.queryOne('SELECT * FROM warranty_records WHERE id = ?', [id]);

    if (!oldRecord) {
      return res.status(404).json({ success: false, message: '找不到此保固卡紀錄' });
    }

    const {
      customer_name,
      customer_phone,
      car_model,
      completion_date,
      license_plate,
      original_color,
      service_brand,
      service_model,
      notes
    } = req.body;

    const formattedPlate = (license_plate || '').toUpperCase().trim();
    const now = new Date().toISOString();
    const operator = req.user?.displayName || req.user?.username || '門市人員';

    const changes = {};
    const fields = [
      ['customer_name', customer_name?.trim()],
      ['customer_phone', customer_phone?.trim()],
      ['car_model', car_model?.trim()],
      ['completion_date', completion_date?.trim()],
      ['license_plate', formattedPlate],
      ['original_color', original_color?.trim()],
      ['service_brand', service_brand?.trim()],
      ['service_model', service_model?.trim()],
      ['notes', notes?.trim()]
    ];

    fields.forEach(([field, newVal]) => {
      if (newVal !== undefined && newVal !== oldRecord[field]) {
        changes[field] = { from: oldRecord[field], to: newVal };
      }
    });

    await db.execute(
      `UPDATE warranty_records SET
        customer_name = ?,
        customer_phone = ?,
        car_model = ?,
        completion_date = ?,
        license_plate = ?,
        original_color = ?,
        service_brand = ?,
        service_model = ?,
        notes = ?,
        updated_by = ?,
        updated_at = ?
      WHERE id = ?`,
      [
        customer_name?.trim() ?? oldRecord.customer_name,
        customer_phone?.trim() ?? oldRecord.customer_phone,
        car_model?.trim() ?? oldRecord.car_model,
        completion_date?.trim() ?? oldRecord.completion_date,
        formattedPlate || oldRecord.license_plate,
        original_color?.trim() ?? oldRecord.original_color,
        service_brand?.trim() ?? oldRecord.service_brand,
        service_model?.trim() ?? oldRecord.service_model,
        notes?.trim() ?? oldRecord.notes,
        operator,
        now,
        id
      ]
    );

    if (Object.keys(changes).length > 0) {
      await db.execute(
        `INSERT INTO record_logs (record_id, action, changed_by, changed_at, changes_json)
         VALUES (?, ?, ?, ?, ?)`,
        [id, 'UPDATE', operator, now, JSON.stringify(changes)]
      );
    }

    const updatedRecord = await db.queryOne('SELECT * FROM warranty_records WHERE id = ?', [id]);
    res.json({ success: true, message: '保固卡資料已成功更新', record: updatedRecord, changes });
  } catch (err) {
    console.error('Error updating warranty record:', err);
    res.status(500).json({ success: false, message: '更新保固卡失敗：' + err.message });
  }
});

app.delete('/api/warranty/records/:id', authenticate, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const record = await db.queryOne('SELECT * FROM warranty_records WHERE id = ?', [id]);
    if (!record) {
      return res.status(404).json({ success: false, message: '找不到此保固卡紀錄' });
    }

    await db.execute('DELETE FROM warranty_records WHERE id = ?', [id]);
    res.json({ success: true, message: '已成功刪除該保固卡紀錄' });
  } catch (err) {
    res.status(500).json({ success: false, message: '刪除保固卡失敗：' + err.message });
  }
});

// --------------------------------------------------------------------------
// Warranty PDF APIs
// --------------------------------------------------------------------------
app.post('/api/warranty/pdf/preview', authenticate, async (req, res) => {
  try {
    const pdfBuffer = await generateWarrantyPDF(req.body);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="preview.pdf"');
    res.send(pdfBuffer);
  } catch (err) {
    console.error('PDF generation error:', err);
    res.status(500).json({ success: false, message: 'PDF 產生失敗: ' + err.message });
  }
});

app.get('/api/warranty/pdf/record/:id', authenticate, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const record = await db.queryOne('SELECT * FROM warranty_records WHERE id = ?', [id]);
    if (!record) {
      return res.status(404).json({ success: false, message: '找不到此保固卡紀錄' });
    }

    const operator = req.user.displayName || req.user.username;
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO record_logs (record_id, action, changed_by, changed_at, changes_json)
       VALUES (?, ?, ?, ?, ?)`,
      [id, 'REPRINT', operator, now, JSON.stringify({ info: '員工列印/查看保固卡' })]
    );

    const pdfBuffer = await generateWarrantyPDF(record);
    const filename = `保固卡_${record.customer_name}_${record.license_plate}_${(record.completion_date || '').replace(/\//g, '-')}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(filename)}"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('PDF error:', err);
    res.status(500).json({ success: false, message: 'PDF 讀取失敗: ' + err.message });
  }
});

app.get('/api/warranty/pdf/download/:id', authenticate, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const record = await db.queryOne('SELECT * FROM warranty_records WHERE id = ?', [id]);
    if (!record) {
      return res.status(404).json({ success: false, message: '找不到此保固卡紀錄' });
    }

    const pdfBuffer = await generateWarrantyPDF(record);
    const filename = `保固卡_${record.customer_name}_${record.license_plate}_${(record.completion_date || '').replace(/\//g, '-')}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('Download error:', err);
    res.status(500).json({ success: false, message: '下載失敗: ' + err.message });
  }
});

app.post('/api/warranty/pdf/download-form', authenticate, async (req, res) => {
  try {
    const pdfBuffer = await generateWarrantyPDF(req.body);
    const name = req.body.customer_name || '車主';
    const plate = (req.body.license_plate || '車牌').toUpperCase();
    const date = (req.body.completion_date || '').replace(/\//g, '-');
    const filename = `保固卡_${name}_${plate}_${date}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    res.send(pdfBuffer);
  } catch (err) {
    console.error('Form download error:', err);
    res.status(500).json({ success: false, message: '下載失敗: ' + err.message });
  }
});

// --------------------------------------------------------------------------
// Deposit Receipts APIs (定金收據)
// --------------------------------------------------------------------------
app.get('/api/deposits', authenticate, async (req, res) => {
  try {
    const { q } = req.query;
    let sql = 'SELECT * FROM deposit_receipts';
    const params = [];

    if (q && q.trim()) {
      const searchTerm = `%${q.trim().toLowerCase()}%`;
      sql += ` WHERE (LOWER(receipt_no) LIKE ? OR LOWER(customer_name) LIKE ? OR LOWER(customer_phone) LIKE ? OR LOWER(car_plate) LIKE ? OR LOWER(car_model) LIKE ?)`;
      params.push(searchTerm, searchTerm, searchTerm, searchTerm, searchTerm);
    }

    sql += ' ORDER BY id DESC';
    const deposits = await db.queryAll(sql, params);
    res.json({ success: true, count: deposits.length, deposits });
  } catch (err) {
    console.error('List deposits error:', err);
    res.status(500).json({ success: false, message: '載入定金收據失敗：' + err.message });
  }
});

app.get('/api/deposits/:id', authenticate, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const deposit = await db.queryOne('SELECT * FROM deposit_receipts WHERE id = ?', [id]);
    if (!deposit) {
      return res.status(404).json({ success: false, message: '找不到此定金收據' });
    }
    res.json({ success: true, deposit });
  } catch (err) {
    res.status(500).json({ success: false, message: '讀取定金收據失敗：' + err.message });
  }
});

app.post('/api/deposits', authenticate, async (req, res) => {
  try {
    const {
      quote_id,
      customer_name,
      customer_phone,
      car_plate,
      car_model,
      deposit_amount,
      payment_method,
      transfer_last5,
      receipt_date,
      appointment_date,
      service_item,
      notes,
      terms_text
    } = req.body;

    if (!customer_name || !customer_phone) {
      return res.status(400).json({ success: false, message: '客戶姓名與電話為必填欄位' });
    }

    const amount = parseInt(deposit_amount, 10);
    if (isNaN(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: '請輸入有效的定金金額' });
    }

    const receipt_no = await generateDepositNo();
    const operator = req.user.displayName || req.user.username;
    const now = new Date().toISOString();
    const defaultTerms =
      '依民法第249條及雙方合約約定，本定金用於為貴車保留專屬施作檔期與材料備料。除因不可歸責於雙方當事人之事由致不能履行外，定金收訖後無法隨意退回，特此開立收據憑證。';

    const result = await db.insert(
      `INSERT INTO deposit_receipts (
        receipt_no, quote_id, customer_name, customer_phone, car_plate, car_model,
        deposit_amount, payment_method, transfer_last5, receipt_date, appointment_date,
        service_item, notes, terms_text, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        receipt_no,
        quote_id ? parseInt(quote_id, 10) : null,
        customer_name.trim(),
        customer_phone.trim(),
        (car_plate || '').toUpperCase().trim(),
        (car_model || '').trim(),
        amount,
        payment_method || '現金',
        (transfer_last5 || '').trim(),
        (receipt_date || now.slice(0, 10)).trim(),
        (appointment_date || '').trim(),
        (service_item || '').trim(),
        (notes || '').trim(),
        (terms_text || defaultTerms).trim(),
        operator,
        now,
        now
      ]
    );

    const createdDeposit = await db.queryOne('SELECT * FROM deposit_receipts WHERE id = ?', [result.id]);
    res.json({ success: true, message: '定金收據已成功開立', deposit: createdDeposit });
  } catch (err) {
    console.error('Create deposit error:', err);
    res.status(500).json({ success: false, message: '開立定金收據失敗：' + err.message });
  }
});

app.put('/api/deposits/:id', authenticate, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const oldDeposit = await db.queryOne('SELECT * FROM deposit_receipts WHERE id = ?', [id]);
    if (!oldDeposit) {
      return res.status(404).json({ success: false, message: '找不到此定金收據' });
    }

    const {
      customer_name,
      customer_phone,
      car_plate,
      car_model,
      deposit_amount,
      payment_method,
      transfer_last5,
      receipt_date,
      appointment_date,
      service_item,
      notes,
      terms_text
    } = req.body;

    const amount = parseInt(deposit_amount, 10);

    await db.execute(
      `UPDATE deposit_receipts SET
        customer_name = ?,
        customer_phone = ?,
        car_plate = ?,
        car_model = ?,
        deposit_amount = ?,
        payment_method = ?,
        transfer_last5 = ?,
        receipt_date = ?,
        appointment_date = ?,
        service_item = ?,
        notes = ?,
        terms_text = ?,
        updated_at = ?
      WHERE id = ?`,
      [
        customer_name?.trim() ?? oldDeposit.customer_name,
        customer_phone?.trim() ?? oldDeposit.customer_phone,
        (car_plate || oldDeposit.car_plate || '').toUpperCase().trim(),
        car_model?.trim() ?? oldDeposit.car_model,
        isNaN(amount) ? oldDeposit.deposit_amount : amount,
        payment_method || oldDeposit.payment_method,
        transfer_last5?.trim() ?? oldDeposit.transfer_last5,
        receipt_date?.trim() ?? oldDeposit.receipt_date,
        appointment_date?.trim() ?? oldDeposit.appointment_date,
        service_item?.trim() ?? oldDeposit.service_item,
        notes?.trim() ?? oldDeposit.notes,
        terms_text?.trim() ?? oldDeposit.terms_text,
        new Date().toISOString(),
        id
      ]
    );

    const updatedDeposit = await db.queryOne('SELECT * FROM deposit_receipts WHERE id = ?', [id]);
    res.json({ success: true, message: '定金收據已成功更新', deposit: updatedDeposit });
  } catch (err) {
    console.error('Update deposit error:', err);
    res.status(500).json({ success: false, message: '更新定金收據失敗：' + err.message });
  }
});

app.delete('/api/deposits/:id', authenticate, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const deposit = await db.queryOne('SELECT * FROM deposit_receipts WHERE id = ?', [id]);
    if (!deposit) {
      return res.status(404).json({ success: false, message: '找不到此定金收據' });
    }

    await db.execute('DELETE FROM deposit_receipts WHERE id = ?', [id]);
    res.json({ success: true, message: '已成功刪除該定金收據' });
  } catch (err) {
    res.status(500).json({ success: false, message: '刪除定金收據失敗：' + err.message });
  }
});

// Serve frontend static files
app.use(express.static(path.join(__dirname, 'public')));

// Fallback to index.html for SPA routing
app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ success: false, message: 'API 路由不存在' });
  }
  res.sendFile(path.resolve(__dirname, 'public', 'index.html'), (err) => {
    if (err && !res.headersSent) {
      res.status(err.status || 500).end();
    }
  });
});

// Start server after database initialization completes
async function startServer() {
  try {
    await initDatabase();
    app.listen(PORT, () => {
      console.log(`====================================================`);
      console.log(` Housewrapper 好室多膜 報價單系統已啟動`);
      console.log(` 服務網址: http://localhost:${PORT}`);
      console.log(` 資料庫引擎: ${db.label}`);
      if (!db.isPostgres) {
        console.log(` [提醒] 尚未設定 DATABASE_URL，目前使用本機 SQLite`);
      }
      console.log(` 門市人員身分驗證已啟用`);
      console.log(`====================================================`);
    });
  } catch (err) {
    console.error('Failed to initialize database and start server:', err);
    process.exit(1);
  }
}

startServer();
