import { MANIFEST_BUILD } from '../src/manifest/market.ts';
import { SQUADS_BUILD } from '../src/programs.ts';

/** The attack suite says nothing about any other build. */
export const PROGRAMS = {
  squads: {
    ...SQUADS_BUILD,
    name: 'Squads Smart Account Program (source 0e51082)',
    file: new URL('../.programs/squads.so', import.meta.url),
  },
  manifest: {
    ...MANIFEST_BUILD,
    name: 'Manifest',
    file: new URL('../.programs/manifest.so', import.meta.url),
  },
};
