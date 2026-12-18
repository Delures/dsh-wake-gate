/**
 * dsh-wake-gate — browser half: settings shown directly on the plugin's own
 * (bundle) page in DSH. Registers into the keyed slot
 * `plugins.bundle.config` under key `<bundle package name>` while the Host
 * serves the `wake-gate` settings namespace (volatile Config fields of the
 * host plugin). This is the single place the form lives: no row page and no
 * Settings section duplicate it. The form is a staged form built on the official
 * SettingsFormModel / SettingsForm / SettingsValueField primitives; saving
 * goes through configForms → ConfigEditor → volatile update, no restart.
 *
 * This file is hand-written plain JS for window.__ModuleLoader__ (no build):
 * factory(require) → { inject, apply }.
 */
window.__ModuleLoader__.load({
  id: 'dsh-wake-gate',
  factory(require) {
    const React = require('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives/client')
    const {
      SettingsForm,
      SettingsValueField,
      SettingsFormModel,
      settingsNumberField,
      settingsTextField,
      Tag,
    } = primitives
    const h = React.createElement

    /** Locale namespace owned by this page. */
    const LOCALE_NS = 'dsh-wake-gate'
    /** Settings namespace = Cordis entry id of the row (`wake-gate`). */
    const SETTINGS_NS = 'wake-gate'
    /** Keyed slot of the bundle's main page and its key (bundle package name). */
    const SLOT = 'plugins.bundle.config'
    const BUNDLE_KEY = 'dsh-wake-gate'
    /** Module-level inject of the browser plugin. */
    const inject = ['slots', 'locale', 'configForms']

    // ------------------------------------------------------------------
    // Locale dictionaries (flat key → string)
    // ------------------------------------------------------------------
    const en = {
      wakeOnComplete: 'Wake on completion',
      wakeOnCompleteHint:
        "All — wake an idle chat for every finished background job or subagent. Marked — only for tasks containing the marker. Off — don't wake (native DSH behaviour).",
      modeAll: 'All completions',
      modeMarked: 'Only marked tasks',
      modeOff: 'Off',
      marker: 'Marker',
      markerHint: "Substring for 'marked' mode: searched in the shell command or in the subagent's start prompt.",
      autoBackgroundAfterMs: 'Auto-background threshold (ms)',
      autoBackgroundAfterMsHint:
        'A shell command still running after this many milliseconds moves to a background job and wakes the chat when it finishes. 0 disables auto-background.',
      maxConsecutiveWakes: 'Max consecutive auto-wakes',
      maxConsecutiveWakesHint:
        'How many times in a row the plugin may wake the chat without a real user message. 4 is the default, -1 means unlimited, 0 never wakes by itself.',
      batchWindowMs: 'Batch window (ms)',
      batchWindowMsHint: 'Debounce: completions within this window are collected into one message.',
      tailLines: 'Output lines in notice',
      tailLinesHint:
        'How many last lines of stdout/stderr go into the wake-up notice. Full output stays available via job_output.',
      maxOutputBytes: 'Output bytes limit',
      maxOutputBytesHint: 'Upper bound for the output tail inside the notice, in bytes.',
      verbose: 'Verbose logging',
      verboseHint: 'Write plugin activity to the DSH log.',
      overridden: 'Overridden',
      reset: 'Reset to default',
      readOnly: 'This deployment stores settings read-only.',
      unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
      invalidNumber: 'Enter a number, or leave blank to use the default.',
    }

    // ------------------------------------------------------------------
    // Field specs for SettingsFormModel
    // ------------------------------------------------------------------
    const MODES = ['all', 'marked', 'off']
    const modeSpec = {
      field: 'wakeOnComplete',
      format(value) {
        return MODES.indexOf(value) >= 0 ? value : 'all'
      },
      parse(text) {
        return MODES.indexOf(text) >= 0 ? { kind: 'set', value: text } : undefined
      },
    }
    const verboseSpec = {
      field: 'verbose',
      format(value) {
        return value === true ? 'true' : 'false'
      },
      parse(text) {
        if (text === 'true') return { kind: 'set', value: true }
        if (text === 'false') return { kind: 'set', value: false }
        return undefined
      },
    }
    const SPECS = [
      modeSpec,
      settingsTextField('marker'),
      settingsNumberField('autoBackgroundAfterMs'),
      settingsNumberField('maxConsecutiveWakes'),
      settingsNumberField('batchWindowMs'),
      settingsNumberField('tailLines'),
      settingsNumberField('maxOutputBytes'),
      verboseSpec,
    ]
    /** Fields rendered with the official SettingsValueField. */
    const VALUE_FIELDS = [
      { field: 'marker', labelKey: 'marker', hintKey: 'markerHint' },
      { field: 'autoBackgroundAfterMs', labelKey: 'autoBackgroundAfterMs', hintKey: 'autoBackgroundAfterMsHint', numeric: true },
      { field: 'maxConsecutiveWakes', labelKey: 'maxConsecutiveWakes', hintKey: 'maxConsecutiveWakesHint', numeric: true },
      { field: 'batchWindowMs', labelKey: 'batchWindowMs', hintKey: 'batchWindowMsHint', numeric: true },
      { field: 'tailLines', labelKey: 'tailLines', hintKey: 'tailLinesHint', numeric: true },
      { field: 'maxOutputBytes', labelKey: 'maxOutputBytes', hintKey: 'maxOutputBytesHint', numeric: true },
    ]

    // ------------------------------------------------------------------
    // Inline styles on DSH design tokens (primitives CSS is not exported)
    // ------------------------------------------------------------------
    const DIVIDER = '0.5px solid var(--dsw-alias-border-l2)'
    const fieldStyle = { display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 0' }
    const headStyle = { display: 'flex', alignItems: 'center', gap: '8px' }
    const labelStyle = {
      flex: '1 1 auto', minWidth: 0, fontSize: '13px', fontWeight: 500, lineHeight: 1.5,
      color: 'var(--dsw-alias-label-primary)',
    }
    const controlStyle = {
      height: '34px', padding: '0 12px', boxSizing: 'border-box', border: '0.5px solid var(--dsw-alias-border-l4)',
      borderRadius: 'var(--dsw-radius-md)', background: 'var(--dsw-alias-bg-layer-3)',
      color: 'var(--dsw-alias-label-primary)', fontSize: '13px',
    }
    const hintStyle = { fontSize: '12px', lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' }
    const resetStyle = {
      border: 'none', background: 'none', padding: 0, font: 'inherit', fontSize: '12px', lineHeight: 1.5,
      color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer',
    }

    function formLabels(t) {
      return {
        unavailable: t('unavailable'),
        readOnly: t('readOnly'),
        saveFailed: t('saveFailed'),
        save: t('save'),
        saving: t('saving'),
      }
    }

    // ------------------------------------------------------------------
    // Controller: SettingsFormModel bound to the `wake-gate` Config form
    // ------------------------------------------------------------------
    function createController(scope) {
      const form = new SettingsFormModel(scope, SPECS)
      const store = form.bind(() => {
        const snapshot = Object.assign({}, form.shell())
        for (const spec of SPECS) snapshot[spec.field] = form.field(spec.field)
        return snapshot
      })
      return { form, store }
    }

    // ------------------------------------------------------------------
    // Components
    // ------------------------------------------------------------------
    function ResetAndTag(props) {
      const { t, overridden, disabled, onReset } = props
      if (!overridden) return null
      return h(
        React.Fragment,
        null,
        h(Tag, { tone: 'neutral' }, t('overridden')),
        h('button', { type: 'button', disabled, onClick: onReset, style: resetStyle }, t('reset')),
      )
    }

    function ModeField(props) {
      const { t, field, disabled, onEdit, onReset } = props
      return h(
        'div',
        { style: Object.assign({}, fieldStyle, { borderBottom: DIVIDER }) },
        h(
          'div',
          { style: headStyle },
          h('label', { htmlFor: 'plugin-config-wake-mode', style: labelStyle }, t('wakeOnComplete')),
          h(ResetAndTag, { t, overridden: field.overridden, disabled, onReset }),
        ),
        h(
          'select',
          {
            id: 'plugin-config-wake-mode',
            disabled,
            value: field.text,
            style: controlStyle,
            onChange: (event) => onEdit(event.target.value),
          },
          h('option', { value: 'all' }, t('modeAll')),
          h('option', { value: 'marked' }, t('modeMarked')),
          h('option', { value: 'off' }, t('modeOff')),
        ),
        h('div', { style: hintStyle }, t('wakeOnCompleteHint')),
      )
    }

    function VerboseField(props) {
      const { t, field, disabled, onEdit, onReset } = props
      return h(
        'div',
        { style: Object.assign({}, fieldStyle, { borderTop: DIVIDER }) },
        h(
          'div',
          { style: headStyle },
          h('label', { htmlFor: 'plugin-config-wake-verbose', style: labelStyle }, t('verbose')),
          h(ResetAndTag, { t, overridden: field.overridden, disabled, onReset }),
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', minHeight: '34px' } },
          h('input', {
            id: 'plugin-config-wake-verbose',
            type: 'checkbox',
            checked: field.text === 'true',
            disabled,
            style: { width: '16px', height: '16px', margin: 0, accentColor: 'var(--dsw-alias-state-business-primary)' },
            onChange: (event) => onEdit(event.target.checked ? 'true' : 'false'),
          }),
        ),
        h('div', { style: hintStyle }, t('verboseHint')),
      )
    }

    function WakeGateCard(props) {
      const t = props.t
      const snapshot = props.useWakeGateCard((value) => value)
      const disabled = !snapshot.writable
      const edit = props.edit
      const resetField = props.resetField
      const makeEdit = (field) => (text) => edit(field, text)
      const makeReset = (field) => () => resetField(field)
      const children = [
        h(ModeField, {
          key: 'wakeOnComplete',
          t,
          field: snapshot.wakeOnComplete,
          disabled,
          onEdit: makeEdit('wakeOnComplete'),
          onReset: makeReset('wakeOnComplete'),
        }),
      ]
      for (const item of VALUE_FIELDS) {
        children.push(
          h(SettingsValueField, {
            key: item.field,
            id: 'plugin-config-wake-' + item.field,
            label: t(item.labelKey),
            hint: t(item.hintKey),
            overriddenLabel: t('overridden'),
            resetLabel: t('reset'),
            invalidLabel: t('invalidNumber'),
            numeric: item.numeric === true,
            disabled,
            text: snapshot[item.field].text,
            overridden: snapshot[item.field].overridden,
            invalid: snapshot[item.field].invalid,
            onEdit: makeEdit(item.field),
            onReset: makeReset(item.field),
          }),
        )
      }
      children.push(
        h(VerboseField, {
          key: 'verbose',
          t,
          field: snapshot.verbose,
          disabled,
          onEdit: makeEdit('verbose'),
          onReset: makeReset('verbose'),
        }),
      )
      return h(
        SettingsForm,
        { labels: formLabels(t), state: snapshot, onSave: props.save, onDiscard: props.discard },
        children,
      )
    }

    // ------------------------------------------------------------------
    // Browser plugin
    // ------------------------------------------------------------------
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(LOCALE_NS, { en }), 'dsh-wake-gate: dictionaries')
      const controller = createController(ctx.configForms.get(SETTINGS_NS))
      ctx.effect(() => () => controller.form.dispose(), 'dsh-wake-gate: form subscription')
      ctx.effect(
        () =>
          ctx.configForms.whileServed([SETTINGS_NS], () =>
            ctx.slots.inject(SLOT, () =>
              ctx.slots.register(
                {
                  name: SLOT,
                  key: BUNDLE_KEY,
                  locale: LOCALE_NS,
                  inject: () => Object.assign({ hooks: { wakeGateCard: controller.store } }, controller.form.actions()),
                },
                WakeGateCard,
              ),
            ),
          ),
        'dsh-wake-gate: settings page',
      )
    }

    return { inject, apply }
  },
})
