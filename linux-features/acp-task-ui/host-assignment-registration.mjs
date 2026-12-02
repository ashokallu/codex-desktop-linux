// Identity of assignment configs minted by this host process. A parsed frame
// cannot acquire this identity merely by copying a trusted server name.
const registrations = new WeakSet();

export function registerHostAssignment(config) {
  registrations.add(config);
  return config;
}

export function isHostAssignment(config) {
  return config !== null && typeof config === 'object' && registrations.has(config);
}
