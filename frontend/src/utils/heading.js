// Compass heading helpers.
// MAVLink ATTITUDE.yaw is reported in the -pi..+pi range (so it can be negative),
// while compass headings are always 0..360. Normalize once and use everywhere so the
// compass card, map marker and 3D twin all agree.

export function normalizeHeading(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return ((num % 360) + 360) % 360;
}

export function headingDegrees(value) {
  return Math.round(normalizeHeading(value)) % 360;
}

export function isHeadingKnown(value) {
  return Number.isFinite(Number(value));
}
