import fs from 'node:fs'
import path from 'node:path'
import { LOCAL_USER_ID } from './projects.mjs'
import { MAX_DOC_LENGTH } from './doc.mjs'

export const escape = value => String(value).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

export const USER = { id: LOCAL_USER_ID, email: 'lokal@localhost', first_name: 'Lokal', last_name: '' }

const FEATURES = {
  collaborators: 0,
  versioning: true,
  dropbox: false,
  github: false,
  gitBridge: false,
  compileTimeout: 300,
  compileGroup: 'standard',
  templates: false,
  references: true,
  referencesSearch: true,
  mendeley: false,
  zotero: false,
  papers: false,
  trackChanges: true,
  trackChangesVisible: true,
  symbolPalette: true,
}

const SETTINGS = {
  mode: 'default',
  editorTheme: 'textmate',
  editorLightTheme: 'textmate',
  editorDarkTheme: 'overleaf_dark',
  fontSize: 12,
  autoComplete: true,
  autoPairDelimiters: true,
  pdfViewer: 'pdfjs',
  syntaxValidation: true,
  previewTabs: false,
  fontFamily: 'lucida',
  lineHeight: 'normal',
  overallTheme: 'system',
  mathPreview: true,
  breadcrumbs: false,
  editorTabs: true,
  nonBlinkingCursor: false,
  referencesSearchMode: 'advanced',
  darkModePdf: false,
  floatingMenu: true,
}

const themes = (text, dark) => text.split(' ').map(name => ({ name, dark }))
const EDITOR_THEMES = [...themes('eclipse overleaf textmate', false), ...themes('cobalt dracula monokai overleaf_dark', true)]

const languageNames = new Intl.DisplayNames('de', { type: 'language' })
const UNKNOWN = { ns: 'Nord-Sotho', kmr: 'Kurmandschi' }
const germanName = code => UNKNOWN[code] ?? languageNames.of(code.replaceAll('_', '-'))

export class Pages {
  constructor(config, projects, constants) {
    this.projects = projects
    this.constants = { ...constants, languages: constants.languages.map(item => ({ ...item, name: germanName(item.code) })).sort((a, b) => a.name.localeCompare(b.name, 'de')) }
    this.manifest = JSON.parse(fs.readFileSync(path.join(config.assets, 'manifest.json'), 'utf8'))
  }

  settings() {
    return { ...SETTINGS, ...this.projects.shared.settings }
  }

  features() {
    return FEATURES
  }

  #render(entry, title, body, metas, siteUrl) {
    const { js = [], css = [] } = this.manifest.entrypoints[entry].assets
    const common = {
      csrfToken: 'lokal',
      baseAssetPath: '/',
      mathJaxPath: `/js/libs/mathjax-${this.constants.versions.mathjax}/tex-svg.js`,
      dictionariesRoot: `/js/dictionaries/${this.constants.versions.dictionaries}/`,
      usersEmail: USER.email,
      user_id: LOCAL_USER_ID,
      ab: {},
      i18n: { currentLangCode: 'de' },
      splitTestVariants: { 'revert-file': 'enabled', 'revert-project': 'enabled' },
      splitTestInfo: {},
      overallThemes: [{ name: 'Dunkel', val: '' }, { name: 'Hell', val: 'light-' }, { name: 'Wie der Rechner', val: 'system' }],
      userSettings: this.settings(),
      inactiveTutorials: this.projects.shared.tutorials,
      navbar: { title: 'Typenook', items: [], currentUrl: '/project', suppressNavbarRight: true, suppressNavContentLinks: true, showSubscriptionLink: false, showSignUpLink: false, sessionUser: { email: USER.email } },
      footer: { showThinFooter: true, showPoweredBy: false, leftItems: [], rightItems: [{ text: 'Quellcode und Lizenzen', url: '/lokal/programm.html#lizenzen' }] },
      ExposedSettings: {
        isOverleaf: false,
        appName: 'Typenook',
        ieeeBrandId: 15, // ohne Wert hält sich die Oberfläche für eine IEEE-Seite und erzwingt das dunkle Design
        adminEmail: '',
        siteUrl,
        hasAffiliationsFeature: false,
        hasSamlFeature: false,
        hasLinkUrlFeature: false,
        hasLinkedProjectFileFeature: false,
        hasLinkedProjectOutputFileFeature: false,
        emailConfirmationDisabled: true,
        maxEntitiesPerProject: 2000,
        maxUploadSize: 200 * 1024 * 1024,
        projectUploadTimeout: 120_000,
        recaptchaDisabled: {},
        textExtensions: this.constants.textExtensions,
        editableFilenames: this.constants.editableFilenames,
        validRootDocExtensions: this.constants.validRootDocExtensions,
        fileIgnorePattern: this.constants.fileIgnorePattern,
        enableSubscriptions: false,
        templateLinks: [],
        labsEnabled: false,
        wikiEnabled: false,
        templatesEnabled: false,
        enablePandocConversions: false,
      },
    }
    const meta = Object.entries({ ...common, ...metas }).filter(([, value]) => value !== undefined).map(([name, value]) => {
      const type = typeof value === 'object' ? 'json' : typeof value
      const content = type === 'json' ? JSON.stringify(value) : value
      return `<meta name="ol-${name}" data-type="${type}"${type === 'boolean' && !value ? '' : ` content="${escape(content)}"`}>`
    })
    const theme = { '': 'dark', system: 'system' }[this.settings().overallTheme] ?? 'light'
    return `<!DOCTYPE html>
<html lang="de"${entry.startsWith('pages/ide') ? ' class="fixed-size-document"' : ''}>
<head>
<meta charset="utf-8">
<title>${escape(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/${this.manifest['main-style.css'].replace(/^\//, '')}" id="main-stylesheet">
${css.map(file => `<link rel="stylesheet" href="${file}">`).join('\n')}
<link rel="stylesheet" href="/lokal/design.css">
<link rel="stylesheet" href="/lokal/lokal.css">
${meta.join('\n')}
</head>
<body class="${entry.startsWith('pages/ide') ? 'application-page' : 'website-redesign application-page'}" data-theme="light" data-initial-theme="${theme}">
${body}
${entry === 'ide-detached' ? '' : '<script src="/lokal/backup-hinweis.js" defer></script>'}
${entry === 'pages/ide' ? '<script src="/lokal/verbindung.js" defer></script><script src="/lokal/editor.js" defer></script>' : ''}
${js.map(file => `<script src="${file}" defer></script>`).join('\n')}
</body>
</html>`
  }

  list(projects, siteUrl) {
    return this.#render('pages/project-list', 'Projekte – Typenook', '<div id="project-list-root"></div>', {
      user: { ...USER, features: FEATURES, refProviders: {} },
      userEmails: [{ email: USER.email, default: true, confirmedAt: '2026-01-01T00:00:00Z' }],
      notifications: [],
      notificationsInstitution: [],
      allInReconfirmNotificationPeriods: [],
      userAffiliations: [],
      tags: this.projects.shared.tags,
      portalTemplates: [{ name: 'Eigene Vorlagen', url: '/lokal/vorlagen.html' }, { name: 'Projekte aus ZIP-Dateien', url: '/lokal/import.html' }],
      prefetchedProjectsBlob: projects,
      groupSubscriptionsPendingEnrollment: [],
      currentUrl: '/project',
    }, siteUrl)
  }

  editor(project, siteUrl, detachRole) {
    const detached = detachRole === 'detached'
    return this.#render(detached ? 'ide-detached' : 'pages/ide', `${project.name} – Typenook`, detached ? '<div id="pdf-preview-detached-root"></div>' : '<main id="ide-root"></main>', {
      project_id: project.id,
      projectName: project.name,
      user: { ...USER, signUpDate: '2026-01-01T00:00:00Z', features: FEATURES, featureSwitches: {}, featureUsage: {}, refProviders: { zotero: true }, writefull: { autoCreatedAccount: false }, alphaProgram: false, betaProgram: false, labsProgram: false, inactiveTutorials: this.projects.shared.tutorials, isAdmin: false },
      learnedWords: this.projects.shared.learned,
      anonymous: false,
      isTokenMember: false,
      isRestrictedTokenMember: false,
      maxDocLength: MAX_DOC_LENGTH,
      maxReconnectGracefullyIntervalMs: 45_000,
      wikiEnabled: false,
      capabilities: [],
      gitBridgeEnabled: false,
      useShareJsHash: true,
      wsRetryHandshake: 5,
      showSymbolPalette: true,
      symbolPaletteAvailable: true,
      showAiFeatures: false,
      detachRole: detachRole ?? '',
      defaultLatexCompiler: 'pdflatex',
      imageNames: [],
      languages: this.constants.languages,
      editorThemes: EDITOR_THEMES,
      legacyEditorThemes: [],
      showUpgradePrompt: false,
      showSupport: false,
      showTemplatesServerPro: false,
      hasTrackChangesFeature: true,
      otMigrationStage: 0,
      projectTags: this.projects.shared.tags.filter(t => t.project_ids.includes(project.id)),
      isSaas: false,
      canUseClsiCache: false,
      compileSettings: { compileTimeout: 300 },
      loadingText: 'Wird geladen',
      translationIoNotLoaded: 'Keine Verbindung zu Typenook. Läuft das Startfenster noch?',
      translationLoadErrorMessage: 'Die Übersetzungen ließen sich nicht laden.',
      translationUnableToJoin: 'Das Projekt ließ sich nicht öffnen.',
    }, siteUrl)
  }

  joinPayload(project, tree, rootDoc, compiler) {
    return {
      _id: project.id,
      name: project.name,
      rootDoc_id: rootDoc?._id,
      mainBibliographyDoc_id: project.state.mainBibliographyDocId,
      rootFolder: [tree],
      publicAccesLevel: 'private',
      dropboxEnabled: false,
      compiler,
      description: '',
      spellCheckLanguage: project.state.spellCheckLanguage ?? 'de',
      referenceFormat: project.state.referenceFormat,
      deletedByExternalDataSource: false,
      owner: { ...USER, _id: LOCAL_USER_ID, privileges: 'owner' },
      members: [],
      invites: [],
      features: FEATURES,
      trackChangesState: { [LOCAL_USER_ID]: !!project.state.trackChanges },
    }
  }
}
