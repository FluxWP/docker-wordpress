// Entry file for every launcher (npm start, Docker, Hostinger / Passenger, which loads the entry with require()).
// The service itself is an ES module; this CommonJS file only starts it.
import('./server.mjs').then((m) => m.start()).catch((e) => {
  console.error(e);
  process.exit(1);
});
