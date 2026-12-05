// The crew's real cars. When one of these names parks, their actual car shows up: a detailed
// model built from a CC BY scan/model (credits in public/models/CREDITS.md) at its real size.
// Add someone: put their name (lower case), car and paint colour in CREW below.
export const REAL_CARS = {
  telluride: { label: 'Kia Telluride', base: 'suv' },
  cx9: { label: 'Mazda CX-9', base: 'suv' },
  cx5: { label: 'Mazda CX-5', base: 'suv' },
  grandhighlander: { label: 'Toyota Grand Highlander', base: 'suv' },
  mazda3: { label: 'Mazda 3', base: 'sedan' },
  rav4: { label: 'Toyota RAV4', base: 'suv' },
  civic: { label: 'Honda Civic', base: 'sedan' },
  accord: { label: 'Honda Accord', base: 'sedan' },
};

// each person's car and its real paint (close to the factory colours)
export const CREW = {
  fahim: { car: 'telluride', color: '#18233a', paint: 'Midnight blue' },
  roni: { car: 'cx9', color: '#5c5f63', paint: 'Grey' },
  mishu: { car: 'cx5', color: '#34507e', paint: 'Light navy blue' },
  robin: { car: 'cx5', color: '#121a2b', paint: 'Dark midnight blue' },
  rafi: { car: 'grandhighlander', color: '#56595d', paint: 'Grey' },
  apurbo: { car: 'mazda3', color: '#0c0d0f', paint: 'Black' },
  sumit: { car: 'rav4', color: '#101113', paint: 'Black' },
  moral: { car: 'civic', color: '#8e9297', paint: 'Silver' },
  navid: { car: 'cx5', color: '#9b1018', paint: 'Red' },
};

/** the crew entry for a name ("Rafi", "rafi ", "Rafi B." all match) */
export function crewMember(name) {
  const first = String(name || '').trim().toLowerCase().split(/\s+/)[0].replace(/[^a-z]/g, '');
  return CREW[first] || null;
}
export const crewCar = (name) => crewMember(name)?.car || null;

/** which model to draw for a claim: their real car unless they picked a bike for tonight */
export function modelFor(claim) {
  if (REAL_CARS[claim.car]) return claim.car;
  if (claim.car === 'bike') return 'bike';
  return crewCar(claim.name) || claim.car || 'sedan';
}
