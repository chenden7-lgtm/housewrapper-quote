require('dotenv').config();
const fs = require('fs');
const path = require('path');

const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const isPostgres = Boolean(DATABASE_URL);

let pgPool = null;
let sqliteDb = null;
let DB_LABEL = '';

if (isPostgres) {
  const { Pool, types } = require('pg');
  // Keep TIMESTAMP (1114) and TIMESTAMPTZ (1184) as ISO-like strings for full compatibility
  types.setTypeParser(1114, (val) => val);
  types.setTypeParser(1184, (val) => val);
  // Keep BIGINT (20) as JS Number for COUNT(*) compatibility
  types.setTypeParser(20, (val) => parseInt(val, 10));

  const isLocalPg = DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1');
  pgPool = new Pool({
    connectionString: DATABASE_URL,
    ssl: isLocalPg ? false : { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  });
  DB_LABEL = 'PostgreSQL (Cloud / Supabase)';
} else {
  const { DatabaseSync } = require('node:sqlite');
  const DATA_DIR = path.join(__dirname, 'data');
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const DB_PATH = path.join(DATA_DIR, 'housewrapper.db');
  sqliteDb = new DatabaseSync(DB_PATH);
  DB_LABEL = `SQLite (${DB_PATH})`;
}

// Convert SQLite-style '?' placeholders to PostgreSQL '$1, $2, ...'
function toPgSql(sql) {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

const db = {
  isPostgres,
  label: DB_LABEL,

  async queryAll(sql, params = []) {
    if (isPostgres) {
      const res = await pgPool.query(toPgSql(sql), params);
      return res.rows;
    }
    return sqliteDb.prepare(sql).all(...params);
  },

  async queryOne(sql, params = []) {
    if (isPostgres) {
      const res = await pgPool.query(toPgSql(sql), params);
      return res.rows[0] || null;
    }
    const row = sqliteDb.prepare(sql).get(...params);
    return row === undefined ? null : row;
  },

  async execute(sql, params = []) {
    if (isPostgres) {
      const res = await pgPool.query(toPgSql(sql), params);
      return { rowCount: res.rowCount };
    }
    const res = sqliteDb.prepare(sql).run(...params);
    return { rowCount: res.changes, lastInsertRowid: Number(res.lastInsertRowid) };
  },

  async insert(sql, params = []) {
    if (isPostgres) {
      const trimmed = sql.trim().replace(/;$/, '');
      const hasReturning = /\bRETURNING\b/i.test(trimmed);
      const finalSql = hasReturning ? trimmed : `${trimmed} RETURNING id`;
      const res = await pgPool.query(toPgSql(finalSql), params);
      return { id: res.rows[0] ? Number(res.rows[0].id) : null };
    }
    const res = sqliteDb.prepare(sql).run(...params);
    return { id: Number(res.lastInsertRowid) };
  },

  async execRaw(sql) {
    if (isPostgres) {
      await pgPool.query(sql);
      return;
    }
    sqliteDb.exec(sql);
  },

  async syncSequences() {
    if (!isPostgres) return;
    const tables = [
      'users',
      'categories',
      'parts',
      'materials',
      'price_rules',
      'vehicles',
      'quotes',
      'warranty_records',
      'record_logs',
      'preset_options',
      'deposit_receipts'
    ];
    for (const t of tables) {
      await pgPool.query(
        `SELECT setval(pg_get_serial_sequence('${t}', 'id'), COALESCE((SELECT MAX(id) FROM ${t}), 1), true)`
      );
    }
  }
};

// Initialize Tables & Seed Initial Data
async function initDatabase() {
  const pk = isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  const tsType = isPostgres ? 'TEXT DEFAULT CURRENT_TIMESTAMP' : 'DATETIME DEFAULT CURRENT_TIMESTAMP';
  const realType = isPostgres ? 'DOUBLE PRECISION' : 'REAL';

  const schemaStatements = [
    `CREATE TABLE IF NOT EXISTS users (
      id ${pk},
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT DEFAULT 'admin',
      created_at ${tsType}
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      created_at ${tsType}
    )`,
    `CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS categories (
      id ${pk},
      name TEXT NOT NULL,
      code TEXT UNIQUE NOT NULL,
      sort_order INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1
    )`,
    `CREATE TABLE IF NOT EXISTS parts (
      id ${pk},
      category_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      sort_order INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      FOREIGN KEY (category_id) REFERENCES categories(id)
    )`,
    `CREATE TABLE IF NOT EXISTS materials (
      id ${pk},
      category_id INTEGER NOT NULL,
      brand TEXT NOT NULL,
      series TEXT NOT NULL,
      warranty_years INTEGER DEFAULT 5,
      description TEXT DEFAULT '',
      sort_order INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      FOREIGN KEY (category_id) REFERENCES categories(id)
    )`,
    `CREATE TABLE IF NOT EXISTS price_rules (
      id ${pk},
      part_id INTEGER NOT NULL,
      material_id INTEGER NOT NULL,
      size_class TEXT NOT NULL,
      price INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (part_id) REFERENCES parts(id),
      FOREIGN KEY (material_id) REFERENCES materials(id),
      UNIQUE(part_id, material_id, size_class)
    )`,
    `CREATE TABLE IF NOT EXISTS vehicles (
      id ${pk},
      brand TEXT NOT NULL,
      model TEXT NOT NULL,
      size_class TEXT NOT NULL DEFAULT 'M',
      sort_order INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1
    )`,
    `CREATE TABLE IF NOT EXISTS quotes (
      id ${pk},
      quote_number TEXT NOT NULL,
      version INTEGER DEFAULT 1,
      parent_quote_id INTEGER DEFAULT NULL,
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      car_plate TEXT NOT NULL,
      car_brand TEXT NOT NULL,
      car_model TEXT NOT NULL,
      car_size TEXT NOT NULL DEFAULT 'M',
      items_json TEXT NOT NULL,
      subtotal INTEGER NOT NULL DEFAULT 0,
      discount_type TEXT DEFAULT 'none',
      discount_value ${realType} DEFAULT 0,
      discount_amount INTEGER DEFAULT 0,
      discount_note TEXT DEFAULT '',
      total_price INTEGER NOT NULL DEFAULT 0,
      valid_date TEXT NOT NULL,
      notes TEXT DEFAULT '',
      status TEXT DEFAULT 'issued',
      created_by TEXT DEFAULT '店長',
      created_at ${tsType},
      updated_at ${tsType}
    )`,
    `CREATE INDEX IF NOT EXISTS idx_quotes_number ON quotes(quote_number)`,
    `CREATE INDEX IF NOT EXISTS idx_quotes_phone ON quotes(customer_phone)`,
    `CREATE INDEX IF NOT EXISTS idx_quotes_plate ON quotes(car_plate)`,
    `CREATE INDEX IF NOT EXISTS idx_quotes_created_at ON quotes(created_at)`,
    `CREATE TABLE IF NOT EXISTS warranty_records (
      id ${pk},
      record_no TEXT UNIQUE NOT NULL,
      quote_id INTEGER DEFAULT NULL,
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      car_model TEXT NOT NULL,
      completion_date TEXT NOT NULL,
      license_plate TEXT NOT NULL,
      original_color TEXT NOT NULL,
      service_brand TEXT NOT NULL,
      service_model TEXT NOT NULL,
      notes TEXT DEFAULT '',
      template_version TEXT NOT NULL DEFAULT 'v1.0',
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_records_plate ON warranty_records(license_plate)`,
    `CREATE INDEX IF NOT EXISTS idx_records_name ON warranty_records(customer_name)`,
    `CREATE INDEX IF NOT EXISTS idx_records_phone ON warranty_records(customer_phone)`,
    `CREATE INDEX IF NOT EXISTS idx_records_date ON warranty_records(completion_date)`,
    `CREATE TABLE IF NOT EXISTS record_logs (
      id ${pk},
      record_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      changed_by TEXT NOT NULL,
      changed_at TEXT NOT NULL,
      changes_json TEXT DEFAULT '{}',
      FOREIGN KEY (record_id) REFERENCES warranty_records(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS preset_options (
      id ${pk},
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS deposit_receipts (
      id ${pk},
      receipt_no TEXT UNIQUE NOT NULL,
      quote_id INTEGER DEFAULT NULL,
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      car_plate TEXT DEFAULT '',
      car_model TEXT DEFAULT '',
      deposit_amount INTEGER NOT NULL DEFAULT 0,
      payment_method TEXT NOT NULL DEFAULT '現金',
      transfer_last5 TEXT DEFAULT '',
      receipt_date TEXT NOT NULL,
      appointment_date TEXT DEFAULT '',
      service_item TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      terms_text TEXT DEFAULT '',
      created_by TEXT NOT NULL,
      created_at ${tsType},
      updated_at ${tsType}
    )`,
    `CREATE INDEX IF NOT EXISTS idx_deposit_no ON deposit_receipts(receipt_no)`,
    `CREATE INDEX IF NOT EXISTS idx_deposit_phone ON deposit_receipts(customer_phone)`,
    `CREATE INDEX IF NOT EXISTS idx_deposit_name ON deposit_receipts(customer_name)`,
    `CREATE INDEX IF NOT EXISTS idx_deposit_plate ON deposit_receipts(car_plate)`,
    `CREATE INDEX IF NOT EXISTS idx_deposit_date ON deposit_receipts(receipt_date)`
  ];

  for (const stmt of schemaStatements) {
    await db.execRaw(stmt);
  }

  // Seed users and synchronize accounts
  const initialUsers = [
    { username: 'chenden7', password: 'q120591', display_name: 'chenden7', role: 'admin' },
    { username: 'chenden8', password: '00000000', display_name: 'chenden8', role: 'admin' },
    { username: 'in', password: '00000000', display_name: 'in', role: 'admin' },
    { username: 'admin', password: 'housewrapper888', display_name: '好室多膜 門市總管', role: 'admin' }
  ];

  for (const u of initialUsers) {
    const existing = await db.queryOne('SELECT id FROM users WHERE username = ?', [u.username]);
    if (!existing) {
      await db.execute(
        'INSERT INTO users (username, password, display_name, role) VALUES (?, ?, ?, ?)',
        [u.username, u.password, u.display_name, u.role]
      );
    } else {
      await db.execute(
        'UPDATE users SET password = ?, display_name = ?, role = ? WHERE username = ?',
        [u.password, u.display_name, u.role, u.username]
      );
    }
  }

  // Seed default settings
  const defaultSettings = [
    { key: 'company_name', value: '好室多膜 Housewrapper 車體工藝' },
    { key: 'company_phone', value: '02-2794-0710' },
    { key: 'company_address', value: '台北市內湖區行愛路111號' },
    { key: 'company_line', value: '@housewrapper' },
    { key: 'company_tax_id', value: '90887766' },
    { key: 'company_hours', value: '週一至週六 10:00 - 19:30（週日採預約制）' },
    { key: 'quote_valid_days', value: '15' },
    {
      key: 'quote_terms',
      value: `1. 本報價單自開立日起 15 天內有效，逾期需重新評估報價。\n2. 施工前需先行清潔檢查並確認原車漆狀態（原漆或重新烤漆）。\n3. 膜料均享有原廠保固卡，非人為因素提供翹邊與起泡免費復原。\n4. 施工需預約安排 2~4 個工作天，敬請提前確認交車日程。\n5. 確認施作需預付 30% 訂金，餘款於完工檢驗驗收後付清。`
    }
  ];

  for (const s of defaultSettings) {
    const existing = await db.queryOne('SELECT count(*) as count FROM settings WHERE key = ?', [s.key]);
    if (Number(existing.count) === 0) {
      await db.execute('INSERT INTO settings (key, value) VALUES (?, ?)', [s.key, s.value]);
    } else if (s.key === 'company_address' || s.key === 'company_phone') {
      await db.execute('UPDATE settings SET value = ? WHERE key = ?', [s.value, s.key]);
    }
  }

  // Sync exact categories (seed if empty)
  const existingCats = (await db.queryAll('SELECT name FROM categories')).map((c) => c.name);
  if (existingCats.length === 0) {
    const categories = [
      { name: '犀牛皮', code: 'ppf', sort: 1 },
      { name: '改色膜', code: 'wrap', sort: 2 },
      { name: '隔熱紙', code: 'tint', sort: 3 },
      { name: '其他', code: 'other', sort: 4 }
    ];
    for (const c of categories) {
      await db.execute('INSERT INTO categories (name, code, sort_order) VALUES (?, ?, ?)', [
        c.name,
        c.code,
        c.sort
      ]);
    }
  }

  // Sync 22 parts (seed if empty)
  const existingParts = (await db.queryAll('SELECT name FROM parts')).map((p) => p.name);
  if (existingParts.length === 0) {
    const catFirst = await db.queryOne('SELECT id FROM categories ORDER BY id ASC LIMIT 1');
    const catId = catFirst ? catFirst.id : 1;
    const partNames = [
      '全車', '前保桿', '引擎蓋', '左前葉', '右前葉', '左前門', '左後門', '左後葉', '左AC',
      '右前門', '右後門', '右後葉', '右AC', '尾箱上', '尾箱中段', '尾箱上（左）', '尾箱上（右）',
      '尾箱下', '後保桿', '左後保桿', '右後保桿', '其他'
    ];
    for (let i = 0; i < partNames.length; i++) {
      await db.execute(
        'INSERT INTO parts (category_id, name, description, sort_order) VALUES (?, ?, ?, ?)',
        [catId, partNames[i], '', i + 1]
      );
    }
  }

  // Sync brands (seed if empty)
  const existingMats = (await db.queryAll('SELECT brand FROM materials')).map((m) => m.brand);
  if (existingMats.length === 0) {
    const catFirst = await db.queryOne('SELECT id FROM categories ORDER BY id ASC LIMIT 1');
    const catId = catFirst ? catFirst.id : 1;
    const brands = ['AX', '3M', 'STEK', 'SUNTEK', '其他'];
    for (let i = 0; i < brands.length; i++) {
      await db.execute(
        'INSERT INTO materials (category_id, brand, series, warranty_years, description, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
        [catId, brands[i], '', 5, '', i + 1]
      );
    }
  }

  // Seed vehicles
  const vehCheck = await db.queryOne('SELECT count(*) as count FROM vehicles');
  if (Number(vehCheck.count) === 0) {
    const vehicles = [
      { brand: 'Tesla 特斯拉', model: 'Model 3', size: 'S' },
      { brand: 'Tesla 特斯拉', model: 'Model Y', size: 'L' },
      { brand: 'Tesla 特斯拉', model: 'Model S', size: 'M' },
      { brand: 'Tesla 特斯拉', model: 'Model X', size: 'XL' },
      { brand: 'Porsche 保時捷', model: 'Macan', size: 'L' },
      { brand: 'Porsche 保時捷', model: 'Cayenne', size: 'XL' },
      { brand: 'Porsche 保時捷', model: '911 Carrera', size: 'M' },
      { brand: 'Porsche 保時捷', model: '718 Boxster / Cayman', size: 'S' },
      { brand: 'Porsche 保時捷', model: 'Taycan', size: 'M' },
      { brand: 'Mercedes-Benz 賓士', model: 'A-Class / CLA', size: 'S' },
      { brand: 'Mercedes-Benz 賓士', model: 'C-Class Sedan/Estate', size: 'M' },
      { brand: 'Mercedes-Benz 賓士', model: 'E-Class', size: 'M' },
      { brand: 'Mercedes-Benz 賓士', model: 'GLC SUV / Coupe', size: 'L' },
      { brand: 'Mercedes-Benz 賓士', model: 'GLE / GLS', size: 'XL' },
      { brand: 'BMW 寶馬', model: '1 / 2 系列', size: 'S' },
      { brand: 'BMW 寶馬', model: '3 / 4 系列 Sedan/Touring', size: 'M' },
      { brand: 'BMW 寶馬', model: '5 系列', size: 'M' },
      { brand: 'BMW 寶馬', model: 'X3 / X4', size: 'L' },
      { brand: 'BMW 寶馬', model: 'X5 / X6', size: 'L' },
      { brand: 'BMW 寶馬', model: 'X7', size: 'XL' },
      { brand: 'Lexus 凌志', model: 'LBX / UX', size: 'S' },
      { brand: 'Lexus 凌志', model: 'NX 200/350', size: 'L' },
      { brand: 'Lexus 凌志', model: 'RX 350/500h', size: 'XL' },
      { brand: 'Toyota 豐田', model: 'RAV4', size: 'L' },
      { brand: 'Toyota 豐田', model: 'Camry / Crown', size: 'M' },
      { brand: 'Toyota 豐田', model: 'Alphard / LM', size: 'XL' }
    ];

    for (const v of vehicles) {
      await db.execute('INSERT INTO vehicles (brand, model, size_class) VALUES (?, ?, ?)', [
        v.brand,
        v.model,
        v.size
      ]);
    }
  }

  // Seed default pricing rules
  const priceCheck = await db.queryOne('SELECT count(*) as count FROM price_rules');
  if (Number(priceCheck.count) === 0) {
    const allParts = await db.queryAll('SELECT id, name FROM parts');
    const allMaterials = await db.queryAll('SELECT id, brand FROM materials');
    const { carPricingData, carPackagePrices } = require('./public/js/pricingData.js');

    const partMap = {
      '前保桿': '前保桿',
      '引擎蓋': '引擎蓋',
      '左前葉': '前葉子版',
      '右前葉': '前葉子版',
      '左前門': '前門',
      '右前門': '前門',
      '左後門': '後門',
      '右後門': '後門',
      '左後葉': '後葉',
      '右後葉': '後葉',
      '左AC': 'AC(不含後葉)',
      '右AC': 'AC(不含後葉)',
      '尾箱上': '尾箱上',
      '尾箱中段': '尾箱下',
      '尾箱上（左）': '尾箱上左右（單邊）',
      '尾箱上（右）': '尾箱上左右（單邊）',
      '尾箱下': '尾箱下',
      '後保桿': '後保桿',
      '左後保桿': '後保桿（單邊）',
      '右後保桿': '後保桿（單邊）'
    };

    const sizes = ['S', 'M', 'L', 'XL', '2XL'];

    for (const p of allParts) {
      for (const m of allMaterials) {
        let matKey = 'axColor';
        if (m.brand === '3M') matKey = 'threeMColor';
        else if (m.brand === 'STEK' || m.brand === 'SUNTEK') matKey = 'importGloss';

        for (const size of sizes) {
          let price = 0;
          if (p.name === '全車') {
            if (m.brand === 'AX') price = carPackagePrices.axE[size] || 65000;
            else if (m.brand === '3M') price = carPackagePrices.threeMGMS[size] || 75000;
            else if (m.brand === 'STEK' || m.brand === 'SUNTEK') {
              const stekMap = { S: 120000, M: 130000, L: 145000, XL: 160000, '2XL': 175000 };
              price = stekMap[size] || 130000;
            } else {
              price = 70000;
            }
          } else {
            const refKey = partMap[p.name] || p.name;
            const tbl = carPricingData.others[matKey];
            if (tbl && tbl[refKey] && tbl[refKey][size]) {
              price = tbl[refKey][size];
            } else if (tbl && tbl[refKey] && tbl[refKey]['M']) {
              price = tbl[refKey]['M'];
            } else if (refKey === '後保桿（單邊）' && tbl && tbl['後保桿']) {
              price = Math.round(tbl['後保桿'][size] / 2);
            } else if (refKey === '尾箱上左右（單邊）' && tbl && tbl['尾箱上']) {
              price = Math.round(tbl['尾箱上'][size] / 2);
            } else {
              price = 8000;
            }
          }
          await db.execute(
            `INSERT INTO price_rules (part_id, material_id, size_class, price)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (part_id, material_id, size_class) DO UPDATE SET price = EXCLUDED.price`,
            [p.id, m.id, size, price]
          );
        }
      }
    }
  }

  // Seed default preset options for warranty cards
  const optionCount = await db.queryOne('SELECT COUNT(*) as count FROM preset_options');
  if (Number(optionCount.count) === 0) {
    const brands = ['AX Film', 'SunTek', 'XPEL', 'STEK', '3M', 'Inozetek', 'TeckWrap', 'KDX'];
    for (let idx = 0; idx < brands.length; idx++) {
      await db.execute('INSERT INTO preset_options (type, name, sort_order) VALUES (?, ?, ?)', [
        'brand',
        brands[idx],
        idx
      ]);
    }

    const models = [
      'TPU 透明高光亮面膜',
      'TPU 緞面啞光防護膜',
      '高光超亮黑頂膜',
      '超啞灰藍',
      '極致高光白',
      '啞面黑',
      '星空黑',
      '冰川藍',
      '水泥灰'
    ];
    for (let idx = 0; idx < models.length; idx++) {
      await db.execute('INSERT INTO preset_options (type, name, sort_order) VALUES (?, ?, ?)', [
        'model',
        models[idx],
        idx
      ]);
    }
  }

  // Seed sample warranty record if table is completely empty
  const warrantyCount = await db.queryOne('SELECT COUNT(*) as count FROM warranty_records');
  if (Number(warrantyCount.count) === 0) {
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO warranty_records (
        record_no, quote_id, customer_name, customer_phone, car_model, completion_date,
        license_plate, original_color, service_brand, service_model, notes,
        template_version, created_by, created_at, updated_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'HW-W-20251119-0001',
        null,
        '郭書豪',
        '0900000000',
        'Tesla Model Y',
        '2025/11/19',
        'EBK-1505',
        '白',
        'AX',
        '超啞灰藍',
        '首發範例保固卡',
        'v1.0',
        '好室多膜 門市總管',
        now,
        '好室多膜 門市總管',
        now
      ]
    );
  }

  // Seed sample deposit receipt if table is completely empty
  const depositCount = await db.queryOne('SELECT COUNT(*) as count FROM deposit_receipts');
  if (Number(depositCount.count) === 0) {
    const yesterday = new Date(Date.now() - 86400000).toISOString();
    await db.execute(
      `INSERT INTO deposit_receipts (
        receipt_no, quote_id, customer_name, customer_phone, car_plate, car_model,
        deposit_amount, payment_method, transfer_last5, receipt_date, appointment_date,
        service_item, notes, terms_text, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'HW-DEP-20261028-0001',
        null,
        '林志偉 先生',
        '0912-345-678',
        'BTQ-8899',
        'Tesla Model Y',
        10000,
        '匯款',
        '88996',
        '2026-10-28',
        '2026-11-06',
        '全車 XPEL 頂級透明犀牛皮施工',
        '已核對匯款後五碼入帳',
        '依民法第249條及雙方合約約定，本定金用於為貴車保留專屬施作檔期與材料備料。除因不可歸責於雙方當事人之事由致不能履行外，定金收訖後無法隨意退回，特此開立收據憑證。',
        '好室多膜 門市總管',
        yesterday,
        yesterday
      ]
    );
  }

  console.log(`Database initialized and verified successfully: ${DB_LABEL}`);
}

// Generate new unique warranty record number
async function generateRecordNo() {
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const prefix = `HW-W-${dateStr}`;
  const rows = await db.queryAll('SELECT record_no FROM warranty_records WHERE record_no LIKE ?', [
    `${prefix}%`
  ]);
  let maxSeq = 0;
  for (const r of rows) {
    const parts = (r.record_no || '').split('-');
    const num = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(num) && num > maxSeq) {
      maxSeq = num;
    }
  }
  const seq = (maxSeq + 1).toString().padStart(4, '0');
  return `${prefix}-${seq}`;
}

// Generate new unique deposit receipt number
async function generateDepositNo() {
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const prefix = `HW-DEP-${dateStr}`;
  const rows = await db.queryAll('SELECT receipt_no FROM deposit_receipts WHERE receipt_no LIKE ?', [
    `${prefix}%`
  ]);
  let maxSeq = 0;
  for (const r of rows) {
    const parts = (r.receipt_no || '').split('-');
    const num = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(num) && num > maxSeq) {
      maxSeq = num;
    }
  }
  const seq = (maxSeq + 1).toString().padStart(4, '0');
  return `${prefix}-${seq}`;
}

module.exports = {
  db,
  initDatabase,
  generateRecordNo,
  generateDepositNo
};
