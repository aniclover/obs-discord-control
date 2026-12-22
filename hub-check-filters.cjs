// Used only by hub-check-blur.cjs and hub-check-cover.cjs: the bot itself never creates filters, the scene
// collection has to hold them. A check adds the missing ones so it also runs on a collection without them; its
// restore removes them again.
'use strict'

const BLUR_FILTER_NAME = 'Blur'
const BLUR_FILTER_KIND = 'scale_filter'
const BLUR_FILTER_SETTINGS = { resolution: '96x54', sampling: 'bilinear' }
const HELPER_FILTER_NAME = 'Blur helper (keep on)'
const HELPER_FILTER_KIND = 'color_filter_v2'

// Creates the Blur filter (disabled) and, when missing, an enabled colour correction filter after it on each
// source that lacks Blur. A source that already has Blur is left alone. Refuses while streaming.
// created receives { sourceName, filterName } before each create, so a failure half-way can still remove them.
// Returns { created } or { refused, created }.
async function addBlurFilters(client, sources, { created = [] } = {}) {
  const { outputActive } = await client.call('GetStreamStatus')
  if (outputActive) return { refused: 'Refusing while the stream is active.', created }
  for (const sourceName of sources) {
    const { filters } = await client.call('GetSourceFilterList', { sourceName })
    const names = new Set(filters.map((f) => f.filterName))
    if (names.has(BLUR_FILTER_NAME)) continue
    // Record each filter before asking OBS: a create that took effect but returned an error is still ours.
    created.push({ sourceName, filterName: BLUR_FILTER_NAME })
    await client.call('CreateSourceFilter', {
      sourceName, filterName: BLUR_FILTER_NAME, filterKind: BLUR_FILTER_KIND, filterSettings: BLUR_FILTER_SETTINGS
    })
    await client.call('SetSourceFilterEnabled', { sourceName, filterName: BLUR_FILTER_NAME, filterEnabled: false })
    if (!names.has(HELPER_FILTER_NAME)) {
      created.push({ sourceName, filterName: HELPER_FILTER_NAME })
      await client.call('CreateSourceFilter', {
        sourceName, filterName: HELPER_FILTER_NAME, filterKind: HELPER_FILTER_KIND
      })
      await client.call('SetSourceFilterEnabled', { sourceName, filterName: HELPER_FILTER_NAME, filterEnabled: true })
    } else {
      // The helper was already there, before the new Blur. Move Blur ahead of it; removing Blur at the end puts
      // the recorded filters back in their order.
      const after = (await client.call('GetSourceFilterList', { sourceName })).filters
      const blur = after.find((f) => f.filterName === BLUR_FILTER_NAME)
      const helper = after.find((f) => f.filterName === HELPER_FILTER_NAME)
      const enabledAfter = after.some((f) => f.filterEnabled && f.filterIndex > blur.filterIndex)
      if (!enabledAfter && helper?.filterEnabled && helper.filterIndex <= blur.filterIndex) {
        await client.call('SetSourceFilterIndex', { sourceName, filterName: BLUR_FILTER_NAME, filterIndex: helper.filterIndex })
      }
    }
  }
  return { created }
}

module.exports = {
  addBlurFilters, BLUR_FILTER_SETTINGS, BLUR_FILTER_NAME, HELPER_FILTER_NAME, HELPER_FILTER_KIND
}
