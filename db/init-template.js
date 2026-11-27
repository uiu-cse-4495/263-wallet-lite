const { Pool } = require('pg');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');

async function ensureDatabaseExists(adminUrl, databaseName) {
  if (!/^[a-zA-Z0-9_]{1,63}$/.test(databaseName)) {
    throw new Error('TEMPLATE_DATABASE_NAME must contain only letters, numbers, and underscores.');
  }

  const adminPool = new Pool({ connectionString: adminUrl });
  try {
    const result = await adminPool.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      databaseName,
    ]);
    if (result.rowCount === 0) {
      await adminPool.query(`CREATE DATABASE "${databaseName}"`);
    }
  } finally {
    await adminPool.end();
  }
}

async function seed(pool) {
  const passwordHash = await bcrypt.hash('admin123', 10);
  await pool.query(
    `INSERT INTO users (name, email, phone, password_hash, role, tier, kyc_status)
     VALUES ('Wallet Lab Admin', 'admin@wallet.lab', NULL, $1, 'admin', 'FULL', 'verified')
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash`,
    [passwordHash],
  );
  await pool.query(
    `INSERT INTO system_accounts (name, balance) VALUES
       ('FEE_POOL', 100000000), ('FLOAT_POOL', 100000000)
     ON CONFLICT (name) DO NOTHING`,
  );
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('Set DATABASE_URL to the wallet template database.');
  }

  if (process.env.TEMPLATE_DATABASE_NAME) {
    if (!process.env.TEAM_DATABASE_ADMIN_URL) {
      throw new Error('Set TEAM_DATABASE_ADMIN_URL when TEMPLATE_DATABASE_NAME is provided.');
    }
    await ensureDatabaseExists(
      process.env.TEAM_DATABASE_ADMIN_URL,
      process.env.TEMPLATE_DATABASE_NAME,
    );
  }

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
    await seed(pool);
    console.log('Wallet-Lite schema and fixtures initialized.');
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { ensureDatabaseExists, seed };
