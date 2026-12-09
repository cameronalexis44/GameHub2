// RAWG platform ids: https://api.rawg.io/docs/#operation/platforms_list
export const PLATFORMS = {
  pc: { label: 'PC', id: 4 },
  ps5: { label: 'PlayStation 5', id: 187 },
  ps4: { label: 'PlayStation 4', id: 18 },
  xboxseries: { label: 'Xbox Series X|S', id: 186 },
  xboxone: { label: 'Xbox One', id: 1 },
  switch: { label: 'Nintendo Switch', id: 7 },
  mac: { label: 'macOS', id: 5 },
  linux: { label: 'Linux', id: 6 },
  ios: { label: 'iOS', id: 3 },
  android: { label: 'Android', id: 21 },
};

export const platformIds = (keys) =>
  keys.map((k) => PLATFORMS[k]?.id).filter(Boolean);
