<script setup>
import { storeToRefs } from 'pinia';
import { computed } from 'vue';
import { t } from '../../../i18n/index.js';
import { useQuickDockStore } from '../../stores/quickDock.js';
import UiSegmented from '../../kit/UiSegmented.vue';

// One-tap layer toggles, place jumps and the Simple/Pro switch above the
// command bar. The owner (src/ui/quickDock.js) publishes the dock and
// answers every button through the store; nothing here holds state.
const quickDock = useQuickDockStore();
const { dock } = storeToRefs(quickDock);
const { act } = quickDock;
const mapOptions = computed(() =>
  (dock.value?.maps ?? []).map((look) => ({ value: look.id, label: t(look.label) })),
);
const modeOptions = computed(() => [
  { value: 'simple', label: t('Simple') },
  { value: 'pro', label: t('Pro') },
]);
</script>

<template>
<nav v-if="dock" id="gev-quick-dock" :data-mode="dock.mode" :aria-label="t('Quick toggles')">
  <div class="quick-dock-toggles">
    <button
      v-for="toggle in dock.toggles"
      :key="toggle.id"
      type="button"
      class="quick-dock-toggle ui-focus"
      :class="{ 'is-on': toggle.on }"
      :data-toggle="toggle.id"
      :aria-pressed="toggle.on ? 'true' : 'false'"
      :aria-busy="toggle.busy ? 'true' : undefined"
      @click="act('toggle', toggle.id)"
    >
      <span class="material-symbols-outlined quick-dock-icon" aria-hidden="true">{{ toggle.icon }}</span>
      <span class="quick-dock-label">{{ t(toggle.label) }}</span>
    </button>
  </div>
  <div class="quick-dock-places" role="group" :aria-label="t('Places')" translate="no">
    <button
      v-for="place in dock.places"
      :key="place.id"
      type="button"
      class="quick-dock-place ui-focus"
      :data-place="place.id"
      @click="act('goTo', place.id)"
    >{{ place.label }}</button>
  </div>
</nav>
<div v-if="dock" id="gev-mode-switch" :data-mode="dock.mode">
  <UiSegmented
    v-if="mapOptions.length > 1"
    class="quick-dock-mode quick-dock-map"
    item-class="quick-dock-mode-btn"
    keyboard="none"
    :label="t('Map style')"
    :options="mapOptions"
    :model-value="dock.map ?? undefined"
    @update:model-value="act('setMap', $event)"
  />
  <UiSegmented
    class="quick-dock-mode"
    item-class="quick-dock-mode-btn"
    keyboard="none"
    :label="t('Simple or Pro view')"
    :options="modeOptions"
    :model-value="dock.mode"
    @update:model-value="act('setMode', $event)"
  />
</div>
</template>
