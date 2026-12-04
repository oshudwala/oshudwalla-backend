const BASE = process.env.API_URL || "http://localhost:8000/api/v1";

async function check(name, fn) {
  try {
    const res = await fn();
    console.log(`✅ PASS: ${name}`, res ? `-> ${res}` : "");
    return true;
  } catch (err) {
    console.error(`❌ FAIL: ${name} ->`, err.message || err);
    return false;
  }
}

async function run() {
  console.log(`\n🔍 Testing Backend at ${BASE}...\n`);
  let passed = 0;
  let total = 0;

  total++;
  if (await check("Health / Doctors API", async () => {
    const r = await fetch(`${BASE}/doctors`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const list = j?.data?.doctors || j?.data || [];
    return `${Array.isArray(list) ? list.length : 0} doctors loaded`;
  })) passed++;

  total++;
  if (await check("Pharmacies Public API", async () => {
    const r = await fetch(`${BASE}/pharmacies`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const list = j?.data?.pharmacies || j?.data || [];
    return `${Array.isArray(list) ? list.length : 0} clinics loaded`;
  })) passed++;

  total++;
  if (await check("Walk-in Lookup Route Mounted", async () => {
    const r = await fetch(`${BASE}/appointments/walk-in/lookup?phone=9999999999`);
    if (r.status === 404) throw new Error("Route 404 Not Found");
    return `Protected route active (HTTP ${r.status})`;
  })) passed++;

  console.log(`\n==============================`);
  console.log(`RESULT: ${passed}/${total} checks passed`);
  console.log(`==============================\n`);
  process.exit(passed === total ? 0 : 1);
}

run();
