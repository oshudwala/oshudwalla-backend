const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
const toMin = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); };
const fmt = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
(async () => {
  const pds = await p.pharmacyDoctor.findMany({
    where: { doctor: { fullName: { contains: 'Deb', mode: 'insensitive' } } },
    include: { doctor: { select: { id: true, fullName: true } }, pharmacy: { select: { name: true } }, schedules: true },
  });
  console.log('--- Deb da assignments ---');
  for (const pd of pds) {
    console.log('pharmacyDoctorId:', pd.id, '| clinic:', pd.pharmacy.name, '| active:', pd.isActive, '| schedules:', pd.schedules.length);
    pd.schedules.forEach((s) => console.log('   ', s.recurrenceType, 'day', s.dayOfWeek, fmt(s.startMinute) + '-' + fmt(s.endMinute), 'active', s.isActive, 'from', s.validFrom.toISOString().slice(0, 10)));
  }

  const PD = process.env.PD;
  const SESSIONS = process.env.SESSIONS;
  if (PD && SESSIONS) {
    const pd = pds.find((x) => x.id === PD);
    if (!pd) { console.error('PD id not found among Deb da assignments'); process.exit(1); }
    const others = await p.doctorSchedule.findMany({ where: { isActive: true, pharmacyDoctor: { doctorId: pd.doctor.id } }, include: { pharmacyDoctor: { include: { pharmacy: { select: { name: true } } } } } });
    const today = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
    const validFrom = new Date(today + 'T00:00:00.000Z');
    for (const sess of JSON.parse(SESSIONS)) {
      const start = toMin(sess.start), end = toMin(sess.end);
      if (!(start < end)) { console.error('Invalid time', sess); process.exit(1); }
      for (const dow of sess.days) {
        const clash = others.find((s) => (s.recurrenceType === 'DAILY' || s.dayOfWeek === dow) && start < s.endMinute && s.startMinute < end);
        if (clash) { console.log('SKIP day', dow, sess.start + '-' + sess.end, 'clashes with', clash.pharmacyDoctor.pharmacy.name, fmt(clash.startMinute) + '-' + fmt(clash.endMinute)); continue; }
        const row = await p.doctorSchedule.create({ data: { pharmacyDoctorId: pd.id, recurrenceType: 'WEEKLY', dayOfWeek: dow, startMinute: start, endMinute: end, slotDurationMinutes: end - start, slotCapacity: 1, validFrom, isActive: true } });
        others.push({ ...row, pharmacyDoctor: { pharmacy: { name: pd.pharmacy.name } } });
        console.log('CREATED day', dow, sess.start + '-' + sess.end);
      }
    }
  }
  await p.$disconnect();
})();
