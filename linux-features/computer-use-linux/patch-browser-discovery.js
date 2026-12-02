const cdpPreferenceProbe = /(\{isFullCdpEnabled:([$\w]+)\}=\{\}\)\{if\(![$\w]+\([$\w]+,([$\w]+)\.type\)\|\|\2==null\|\|!await )\2\(\)(\)return \3;let [$\w]+=\3\.capabilities\?\.tab\?\?\[\])/g;
const fallbackMarker = "Linux IAB discovery continued with full CDP disabled";

function patchBrowserDiscovery(source) {
  if (source.includes(fallbackMarker)) return source;
  if ([...source.matchAll(cdpPreferenceProbe)].length !== 1) {
    throw new Error("Could not locate the unique browser discovery full-CDP preference probe");
  }
  // The optional CDP preference may fail independently of an authenticated
  // IAB handshake. Keep the backend's base capabilities and leave every
  // session and command authorization check in the upstream service.
  return source.replace(cdpPreferenceProbe, (_, before, readPreference, backend, after) =>
    `${before}Promise.resolve().then(${readPreference}).catch(error=>{` +
    `if(${backend}.type!=="iab"||error?.name!=="ConfigReadError")throw error;` +
    `console.warn(${JSON.stringify(fallbackMarker)});return false})${after}`);
}

module.exports = { patchBrowserDiscovery };
