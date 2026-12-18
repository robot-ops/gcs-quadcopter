// A GPS position is "real" only when it is a finite coordinate and not the
// FC's default 0,0 placeholder before a fix is acquired.
export function isValidGps(latitude, longitude) {
  const lat = Number(latitude);
  const lng = Number(longitude);
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    !(lat === 0 && lng === 0) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180
  );
}
