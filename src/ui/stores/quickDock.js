import { defineStore } from 'pinia';
import { shallowRef } from 'vue';
import { createOwners } from './owners.js';

/**
 * The Quick Dock as its view renders it: one-tap layer toggles, place jumps
 * and the Simple/Pro switch. Its owner (src/ui/quickDock.js) publishes a
 * frozen view and answers the buttons through act().
 */
export const useQuickDockStore = defineStore('gev-quick-dock', () => {
  const owners = createOwners();

  /**
   * The presented dock; null until an owner publishes, and the view renders
   * nothing until then.
   * @type {import('vue').ShallowRef<null | {
   *   mode: 'simple'|'pro',
   *   toggles: ReadonlyArray<{ id: string, label: string, icon: string, on: boolean, busy: boolean }>,
   *   places: ReadonlyArray<{ id: string, label: string }>,
   * }>}
   */
  const dock = shallowRef(null);

  /** @param {?object} next */
  function publish(next) {
    dock.value = next;
  }

  /** @param {Record<string, Function>} actions */
  function connect(actions) {
    return owners.connect(actions);
  }

  function detach(token) {
    owners.detach(token);
  }

  /** Run the newest owner's answer to `name`. */
  function act(name, ...args) {
    return owners.act(name, ...args);
  }

  return { dock, publish, connect, detach, act };
});
