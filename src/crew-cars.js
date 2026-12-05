// The crew's real cars. When one of these names parks, their actual car shows up: a detailed
// model built from a CC BY scan/model (credits in public/models/CREDITS.md) at its real size.
// Add someone: put their name (lower case) and the model id here.
export const REAL_CARS = {
  telluride: { label: 'Kia Telluride', base: 'suv' },
  cx9: { label: 'Mazda CX-9', base: 'suv' },
  cx5: { label: 'Mazda CX-5', base: 'suv' },
  grandhighlander: { label: 'Toyota Grand Highlander', base: 'suv' },
  mazda3: { label: 'Mazda 3', base: 'sedan' },
  rav4: { label: 'Toyota RAV4', base: 'suv' },
  accord: { label: 'Honda Accord', base: 'sedan' },
};

export const CREW_CARS = {
  fahim: 'telluride',
  roni: 'cx9',
  mishu: 'cx5',
  robin: 'cx5',
  rafi: 'grandhighlander',
  apurbo: 'mazda3',
  sumit: 'rav4',
  moral: 'accord',
  navid: 'cx5',
};

/** the real car for a name ("Rafi", "rafi ", "Rafi B." all match) */
export function crewCar(name) {
  const first = String(name || '').trim().toLowerCase().split(/\s+/)[0].replace(/[^a-z]/g, '');
  return CREW_CARS[first] || null;
}

/** which model to draw for a claim: their real car unless they picked a bike for tonight */
export function modelFor(claim) {
  if (REAL_CARS[claim.car]) return claim.car;
  if (claim.car === 'bike') return 'bike';
  return crewCar(claim.name) || claim.car || 'sedan';
}
