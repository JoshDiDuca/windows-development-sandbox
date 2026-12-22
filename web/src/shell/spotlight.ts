// The command palette's door. Mantine's spotlight (store, list, search) is a chunk downloaded the first time the palette
// is asked for; until then this is all the shell holds. `CommandPalette` registers the real one when it mounts.
export interface PaletteApi {
  readonly open: () => void;
  readonly toggle: () => void;
}

let real: PaletteApi | undefined;
let pendingOpen = false;
const wanting = new Set<() => void>();

/** Called by the palette once it is mounted: the open it was waiting for happens now. */
export function registerPalette(api: PaletteApi): () => void {
  real = api;
  if (pendingOpen) {
    pendingOpen = false;
    api.open();
  }
  return () => {
    if (real === api) real = undefined;
  };
}

/** Tells the shell to mount the palette when it is first asked for. */
export function onPaletteWanted(listener: () => void): () => void {
  wanting.add(listener);
  return () => void wanting.delete(listener);
}

export const palette: PaletteApi = {
  open() {
    if (real) real.open();
    else {
      pendingOpen = true;
      wanting.forEach((l) => l());
    }
  },
  toggle() {
    if (real) real.toggle();
    else palette.open();
  },
};
