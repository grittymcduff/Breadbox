// A readable name for this browser and device, like "Safari on iPhone".
export const deviceLabel = () => {
  const u = navigator.userAgent;
  const b = /Edg\//.test(u)
    ? 'Edge'
    : /Chrome\//.test(u)
      ? 'Chrome'
      : /Firefox\//.test(u)
        ? 'Firefox'
        : /Safari\//.test(u)
          ? 'Safari'
          : 'Browser';
  const o = /iPhone/.test(u)
    ? 'iPhone'
    : /iPad/.test(u)
      ? 'iPad'
      : /Android/.test(u)
        ? 'Android'
        : /Mac/.test(u)
          ? 'Mac'
          : /Windows/.test(u)
            ? 'Windows'
            : /Linux/.test(u)
              ? 'Linux'
              : 'a device';
  return `${b} on ${o}`;
};
