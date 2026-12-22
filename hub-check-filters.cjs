// Used only by hub-check-blur.cjs and hub-check-cover.cjs: the bot itself never creates filters, the scene
// collection has to hold them. A check adds the missing ones so it also runs on a collection without them; its
// restore removes them again.
'use strict'

const BLUR_FILTER_NAME = 'Blur'
const BLUR_FILTER_KIND = 'scale_filter'
const BLUR_FILTER_SETTINGS = { resolution: '96x54', sampling: 'bilinear' }

// Creates the Blur filter, disabled, on each source that lacks it. A filter that is already there is not
// written to. Refuses while streaming. Returns { created: [source] } or { refused, created: [] }.
async function addBlurFilters(client, sources) {
  const { outputActive } = await client.call('GetStreamStatus')
  if (outputActive) return { refused: 'Refusing while the stream is active.', created: [] }
  const created = []
  for (const sourceName of sources) {
    const { filters } = await client.call('GetSourceFilterList', { sourceName })
    if (filters.some((f) => f.filterName === BLUR_FILTER_NAME)) continue
    await client.call('CreateSourceFilter', {
      sourceName, filterName: BLUR_FILTER_NAME, filterKind: BLUR_FILTER_KIND, filterSettings: BLUR_FILTER_SETTINGS
    })
    await client.call('SetSourceFilterEnabled', { sourceName, filterName: BLUR_FILTER_NAME, filterEnabled: false })
    created.push(sourceName)
  }
  return { created }
}

module.exports = { addBlurFilters, BLUR_FILTER_SETTINGS }
