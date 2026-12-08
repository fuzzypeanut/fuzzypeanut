import { mount } from 'svelte';
import './editor-styles';
import App from './App.svelte';
import { createLocalServices } from './integration/local/adapters';
import type { DocumentServices } from './integration/types';

/**
 * Mounts the Documents app. A host (FuzzyPeanut) passes its own services; standalone builds use the
 * local browser-storage adapters.
 */
export function mountDocuments(target: HTMLElement, services: DocumentServices = createLocalServices()) {
  return mount(App, { target, props: { services } });
}

const target = document.getElementById('app');
if (target) mountDocuments(target);
