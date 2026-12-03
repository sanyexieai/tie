<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

interface HeaderAction {
  id: string
  label: string
  text: string
  disabled?: boolean
  pressed?: boolean
  expanded?: boolean
  textButton?: boolean
}

const props = defineProps<{
  label: string
  count: string
  expanded: boolean
  toggleTitle: string
  actions: HeaderAction[]
  staticTitle?: boolean
}>()
const emit = defineEmits<{ toggle: []; action: [id: string] }>()
const header = ref<HTMLElement | null>(null)
const titleContent = ref<HTMLElement | null>(null)
const titleButton = ref<HTMLButtonElement | null>(null)
const toolbar = ref<HTMLElement | null>(null)
const overflowButton = ref<HTMLButtonElement | null>(null)
const menu = ref<HTMLElement | null>(null)
const collapsed = ref(false)
const menuOpen = ref(false)
const menuStyle = ref<Record<string, string>>({})
let observer: ResizeObserver | undefined

function closeMenu(restoreFocus = true) {
  if (!menuOpen.value) return
  menuOpen.value = false
  if (restoreFocus) void nextTick(() => (overflowButton.value ?? titleButton.value)?.focus())
}

function measure() {
  if (!header.value || !titleContent.value || !toolbar.value) return
  const style = getComputedStyle(header.value)
  const width = header.value.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
  const gap = parseFloat(style.columnGap) || 0
  const needed = titleContent.value.getBoundingClientRect().width + toolbar.value.getBoundingClientRect().width + gap
  const next = props.actions.length > 0 && needed > width + .5
  if (next !== collapsed.value) {
    collapsed.value = next
    closeMenu()
  }
}

function positionMenu() {
  if (!menuOpen.value || !overflowButton.value || !menu.value) return
  const rect = overflowButton.value.getBoundingClientRect()
  const width = Math.min(menu.value.getBoundingClientRect().width, window.innerWidth - 16)
  const below = window.innerHeight - rect.bottom - 8
  const above = rect.top - 8
  const openAbove = menu.value.scrollHeight > below && above > below
  menuStyle.value = {
    left: `${Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))}px`,
    right: 'auto',
    top: openAbove ? 'auto' : `${rect.bottom + 4}px`,
    bottom: openAbove ? `${window.innerHeight - rect.top + 4}px` : 'auto',
    maxHeight: `${Math.max(80, openAbove ? above - 4 : below - 4)}px`,
  }
}

async function openMenu() {
  menuOpen.value = true
  await nextTick()
  positionMenu()
  menu.value?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
}

function runAction(action: HeaderAction) {
  if (action.disabled) return
  closeMenu()
  emit('action', action.id)
}

function onOutsidePointer(event: PointerEvent) {
  const target = event.target
  if (!(target instanceof Node) || overflowButton.value?.contains(target) || menu.value?.contains(target)) return
  closeMenu(false)
}

function onMobileBack(event: Event) {
  const detail = (event as CustomEvent<{ handled?: boolean }>).detail
  if (!menuOpen.value || !detail || detail.handled) return
  closeMenu()
  detail.handled = true
}

function onKeydown(event: KeyboardEvent) {
  if (!menuOpen.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeMenu()
    return
  }
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || !menu.value?.contains(event.target as Node)) return
  const buttons = [...menu.value.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
  if (!buttons.length) return
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
    : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
  event.preventDefault()
  buttons[next]?.focus()
}

watch(() => [props.label, props.count, props.actions], () => { void nextTick(measure) }, { deep: true })

onMounted(() => {
  observer = new ResizeObserver(measure)
  for (const element of [header.value, titleContent.value, toolbar.value]) if (element) observer.observe(element)
  measure()
  document.addEventListener('pointerdown', onOutsidePointer)
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('tie:mobile-back', onMobileBack)
  window.addEventListener('scroll', positionMenu, true)
  window.addEventListener('resize', positionMenu)
})
onBeforeUnmount(() => {
  observer?.disconnect()
  document.removeEventListener('pointerdown', onOutsidePointer)
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('tie:mobile-back', onMobileBack)
  window.removeEventListener('scroll', positionMenu, true)
  window.removeEventListener('resize', positionMenu)
})
</script>

<template>
  <div ref="header" class="sidebar-section-title">
    <span v-if="staticTitle" class="sidebar-section-static-title">
      <span ref="titleContent" class="sidebar-section-label"><span>{{ label }}</span><small v-if="count" class="sidebar-page-count">{{ count }}</small></span>
    </span>
    <button v-else ref="titleButton" type="button" class="skills-section-toggle" :aria-expanded="expanded" :title="toggleTitle" @click="emit('toggle')">
      <span ref="titleContent" class="sidebar-section-label">
        <span class="skills-section-chevron" aria-hidden="true">{{ expanded ? '▾' : '▸' }}</span>
        <span>{{ label }}</span>
        <small v-if="count" class="sidebar-page-count">{{ count }}</small>
      </span>
    </button>
    <div ref="toolbar" class="sidebar-section-actions" :class="{ 'sidebar-section-measure': collapsed }" :aria-hidden="collapsed || undefined" :inert="collapsed || undefined">
      <button
        v-for="action in actions"
        :key="action.id"
        type="button"
        :class="{ 'sidebar-text-action': action.textButton }"
        :title="action.label"
        :aria-label="action.label"
        :disabled="action.disabled"
        :aria-pressed="action.pressed"
        :aria-expanded="action.expanded"
        @click="emit('action', action.id)"
      >{{ action.text }}</button>
    </div>
    <button v-if="collapsed" ref="overflowButton" type="button" class="sidebar-section-overflow" :aria-label="`${label}操作`" aria-haspopup="menu" :aria-expanded="menuOpen" @click="menuOpen ? closeMenu() : openMenu()" @keydown.down.prevent="openMenu">⋯</button>
    <Teleport to="body">
      <div v-if="menuOpen" ref="menu" class="tree-action-menu tree-action-menu-portal sidebar-section-menu" role="menu" :aria-label="`${label}操作`" :style="menuStyle">
        <button
          v-for="action in actions"
          :key="action.id"
          type="button"
          :role="action.pressed === undefined ? 'menuitem' : 'menuitemcheckbox'"
          :aria-label="action.label"
          :aria-checked="action.pressed"
          :aria-expanded="action.expanded"
          :disabled="action.disabled"
          @click="runAction(action)"
        >{{ action.pressed ? '✓ ' : '' }}{{ action.label }}</button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.sidebar-section-title { position: relative; flex-wrap: nowrap; }
.skills-section-toggle { min-width: 0; overflow: hidden; white-space: nowrap; }
.sidebar-section-label { display: inline-flex; flex: none; align-items: center; gap: 6px; white-space: nowrap; }
.sidebar-page-count { flex: none; margin-right: 0; white-space: nowrap; }
.sidebar-section-actions { flex: none; width: max-content; white-space: nowrap; }
.sidebar-section-actions button { flex: none; white-space: nowrap; }
.sidebar-section-measure { position: absolute; top: 0; right: 0; visibility: hidden; pointer-events: none; }
.sidebar-section-title .sidebar-section-overflow { flex: none; width: 22px; height: 22px; border-radius: 5px; padding: 0; line-height: 20px; }
.sidebar-section-overflow:hover { color: var(--text); background: var(--bg-selected); }
.sidebar-section-menu { min-width: 160px; max-width: calc(100vw - 16px); overflow-y: auto; }
.sidebar-section-menu button:disabled { opacity: .45; cursor: default; }
</style>
