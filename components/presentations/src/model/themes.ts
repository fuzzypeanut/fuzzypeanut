import type { Theme } from './types';

/** Built-in presentation themes. Original palettes; fonts are bundled OFL fonts or common system fonts. */
export const THEMES: Theme[] = [
  {
    id: 'simple-light',
    name: 'Simple Light',
    colors: {
      dk1: '#202124', lt1: '#ffffff', dk2: '#3c4043', lt2: '#f1f3f4',
      accent1: '#1a73e8', accent2: '#e8710a', accent3: '#188038', accent4: '#d93025', accent5: '#9334e6', accent6: '#12b5cb',
      hlink: '#1a73e8',
    },
    fonts: { heading: 'Roboto', body: 'Roboto' },
  },
  {
    id: 'simple-dark',
    name: 'Simple Dark',
    colors: {
      dk1: '#ffffff', lt1: '#1f2329', dk2: '#e8eaed', lt2: '#2d333b',
      accent1: '#8ab4f8', accent2: '#fbbc04', accent3: '#81c995', accent4: '#f28b82', accent5: '#c58af9', accent6: '#78d9ec',
      hlink: '#8ab4f8',
    },
    fonts: { heading: 'Montserrat', body: 'Open Sans' },
  },
  {
    id: 'harvest',
    name: 'Harvest',
    colors: {
      dk1: '#3b2f2a', lt1: '#fbf7f0', dk2: '#5c4a3f', lt2: '#efe5d6',
      accent1: '#c8553d', accent2: '#f28f3b', accent3: '#588b8b', accent4: '#ffd5c2', accent5: '#2d3047', accent6: '#93b7be',
      hlink: '#c8553d',
    },
    fonts: { heading: 'Playfair Display', body: 'Lato' },
  },
  {
    id: 'ocean',
    name: 'Ocean',
    colors: {
      dk1: '#0b2545', lt1: '#ffffff', dk2: '#13315c', lt2: '#e7f0fa',
      accent1: '#134074', accent2: '#00a6a6', accent3: '#efca08', accent4: '#f49f0a', accent5: '#8da9c4', accent6: '#5aa9e6',
      hlink: '#00a6a6',
    },
    fonts: { heading: 'Montserrat', body: 'Roboto' },
  },
  {
    id: 'editorial',
    name: 'Editorial',
    colors: {
      dk1: '#111111', lt1: '#ffffff', dk2: '#444444', lt2: '#f4f1ea',
      accent1: '#b5121b', accent2: '#1d3557', accent3: '#457b9d', accent4: '#a8dadc', accent5: '#e9c46a', accent6: '#2a9d8f',
      hlink: '#b5121b',
    },
    fonts: { heading: 'Merriweather', body: 'Open Sans' },
  },
];

export const FONT_FAMILIES = [
  'Roboto', 'Open Sans', 'Lato', 'Montserrat', 'Merriweather', 'Playfair Display', 'Source Code Pro',
  'Arial', 'Georgia', 'Times New Roman', 'Courier New', 'Verdana', 'Trebuchet MS', 'Tahoma',
];

export const FONT_SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 40, 44, 48, 54, 60, 66, 72, 80, 88, 96];
