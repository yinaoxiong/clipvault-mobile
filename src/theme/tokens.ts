export type ThemeMode = 'light' | 'dark'

export interface ThemePalette {
  mode: ThemeMode
  bg: string
  surface: string
  surfaceSub: string
  raised: string
  field: string
  edge: string
  edgeStrong: string
  ink: string
  inkSecondary: string
  muted: string
  accent: string
  accentSoft: string
  accentBorder: string
  ok: string
  okSoft: string
  okInk: string
  warnSoft: string
  warnInk: string
  danger: string
  dangerSoft: string
  kindTextBg: string
  kindTextInk: string
  kindImageBg: string
  kindImageInk: string
  kindFilesBg: string
  kindFilesInk: string
}

export const LIGHT_THEME: ThemePalette = {
  mode: 'light',
  bg: '#f4f4f4',
  surface: '#ffffff',
  surfaceSub: '#fafafa',
  raised: '#f2f4f8',
  field: '#ffffff',
  edge: '#e4e6eb',
  edgeStrong: '#cfd4dc',
  ink: '#212121',
  inkSecondary: '#5c6066',
  muted: '#8c9199',
  accent: '#5870ff',
  accentSoft: '#eef1ff',
  accentBorder: '#c5d0ff',
  ok: '#16a34a',
  okSoft: '#ecfdf3',
  okInk: '#15803d',
  warnSoft: '#fffbeb',
  warnInk: '#b45309',
  danger: '#dc2626',
  dangerSoft: '#fef2f2',
  kindTextBg: '#eef2ff',
  kindTextInk: '#4f46e5',
  kindImageBg: '#f5f3ff',
  kindImageInk: '#7c3aed',
  kindFilesBg: '#ecfdf5',
  kindFilesInk: '#059669',
}

export const DARK_THEME: ThemePalette = {
  mode: 'dark',
  bg: '#12141a',
  surface: '#1b1f27',
  surfaceSub: '#171a21',
  raised: '#242934',
  field: '#161920',
  edge: '#2a303d',
  edgeStrong: '#3b4354',
  ink: '#f0f2f7',
  inkSecondary: '#aeb5c2',
  muted: '#7a8291',
  accent: '#7c8fff',
  accentSoft: '#202744',
  accentBorder: '#3b4a82',
  ok: '#22c55e',
  okSoft: '#132a1d',
  okInk: '#4ade80',
  warnSoft: '#2e2412',
  warnInk: '#fbbf24',
  danger: '#f87171',
  dangerSoft: '#2f1618',
  kindTextBg: '#232846',
  kindTextInk: '#93a6ff',
  kindImageBg: '#2a2042',
  kindImageInk: '#c4b5fd',
  kindFilesBg: '#142c24',
  kindFilesInk: '#6ee7b7',
}

export function getTheme(mode: ThemeMode): ThemePalette {
  return mode === 'dark' ? DARK_THEME : LIGHT_THEME
}
