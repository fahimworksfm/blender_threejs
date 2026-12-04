// Shared "who's parking where tonight" storage.
//
// Leave empty to run in local mode (claims stay in this browser only, handy for
// testing). To share with the crew, create a free Firebase Realtime Database and
// paste its URL here, e.g. 'https://the-spot-12345-default-rtdb.firebaseio.com'.
// Setup steps are in the README.
export const FIREBASE_DB_URL = import.meta.env.VITE_FIREBASE_DB_URL || '';

// A night runs until 6 AM New York time, so 1 AM hangs still count as "tonight".
export const NIGHT_ROLLOVER_HOUR = 6;
export const TIME_ZONE = 'America/New_York';
