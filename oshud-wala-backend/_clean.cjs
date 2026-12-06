const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
const fm = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const APPLY = process.env.APPLY === '1';
(async () => {
  console.log('MODE:', APPLY ? 'APPLY (deleting)' : 'DRY RUN (nothing changes)');

  // 1. Slots with NO appointments: pure generated/fake rows, safe to delete
  const orphan = await p.appointmentSlot.findMany({
    where: { appointments: { none: {} } },
    include: { pharmacyDoctor: { include: { doctor: { select: { fullName: true } }, pharmacy: { select: { name: true } } } } },
  });
  console.log('\n[1] Slots with zero appointments:', orphan.length);
  const byDoc = {};
  orphan.forEach((s) => {
    const k = s.pharmacyDoctor.doctor.fullName + ' @ ' + s.pharmacyDoctor.pharmacy.name;
    byDoc[k] = (byDoc[k] || 0) + 1;
  });
  console.table(byDoc);
  console.table(orphan.filter((s) => s.capacity >= 10).slice(0, 15).map((s) => ({
    doctor: s.pharmacyDoctor.doctor.fullName, date: s.slotDate.toISOString().slice(0, 10),
    time: fm(s.startMinute) + '-' + fm(s.endMinute), capacity: s.capacity,
  })));

  // 2. Slots that DO have appointments (kept: appointment history)
  const used = await p.appointmentSlot.count({ where: { appointments: { some: {} } } });
  console.log('[2] Slots with appointments (KEPT, history):', used);

  // 3. Schedules: who created them (audit log). No audit row = inserted directly by a script
  const scheds = await p.doctorSchedule.findMany({
    include: { pharmacyDoctor: { include: { doctor: { select: { fullName: true } }, pharmacy: { select: { name: true } } } } },
  });
  const logs = await p.auditLog.findMany({ where: { action: 'DOCTOR_SCHEDULE_CREATED' }, select: { entityId: true, actorRole: true, createdAt: true } });
  const logMap = new Map(logs.map((l) => [l.entityId, l]));
  console.log('\n[3] DoctorSchedule rows:', scheds.length);
  console.table(scheds.map((s) => {
    const l = logMap.get(s.id);
    return {
      id: s.id.slice(0, 8), doctor: s.pharmacyDoctor.doctor.fullName, clinic: s.pharmacyDoctor.pharmacy.name,
      type: s.recurrenceType, dow: s.dayOfWeek, time: fm(s.startMinute) + '-' + fm(s.endMinute),
      createdBy: l ? l.actorRole + ' ' + l.createdAt.toISOString().slice(0, 16) : 'NO AUDIT (script/seed)',
    };
  }));

  // 4. Appointments (test bookings you may want to cancel)
  const appts = await p.appointment.findMany({
    orderBy: { bookedAt: 'desc' }, take: 40,
    include: { patient: { select: { fullName: true } }, pharmacyDoctor: { include: { doctor: { select: { fullName: true } }, pharmacy: { select: { name: true } } } } },
  });
  console.log('\n[4] Latest appointments:');
  console.table(appts.map((a) => ({
    id: a.id.slice(0, 8), patient: a.patient.fullName, doctor: a.pharmacyDoctor.doctor.fullName,
    clinic: a.pharmacyDoctor.pharmacy.name, date: a.appointmentDate.toISOString().slice(0, 10),
    token: a.tokenNumber, status: a.status, slot: a.slotId ? 'yes' : 'none',
  })));

  if (APPLY && orphan.length) {
    const r = await p.appointmentSlot.deleteMany({ where: { id: { in: orphan.map((s) => s.id) } } });
    console.log('\nDELETED unused slots:', r.count);
  }
  await p.$disconnect();
})();
