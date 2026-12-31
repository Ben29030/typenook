import { expressify } from '@overleaf/promise-utils'
import logger from '@overleaf/logger'
import AuthenticationController from '../../../../app/src/Features/Authentication/AuthenticationController.mjs'
import AuthorizationMiddleware from '../../../../app/src/Features/Authorization/AuthorizationMiddleware.mjs'
import RateLimiterMiddleware from '../../../../app/src/Features/Security/RateLimiterMiddleware.mjs'
import { RateLimiter } from '../../../../app/src/infrastructure/RateLimiter.mjs'

const MAX_TEXT_LENGTH = 20000
const MAX_SEGMENTS = 5000
const MAX_REPLACEMENTS = 5
const TIMEOUT_MS = 30000

// Spracheinstellung des Projekts → LanguageTool. Andere Sprachen werden nicht geprüft.
const LANGUAGES = {
  ar: 'ar',
  be_BY: 'be-BY',
  br: 'br-FR',
  ca: 'ca-ES',
  da: 'da-DK',
  de: 'de-DE',
  de_AT: 'de-AT',
  de_CH: 'de-CH',
  el: 'el-GR',
  en: 'en-US',
  en_AU: 'en-AU',
  en_CA: 'en-CA',
  en_GB: 'en-GB',
  en_US: 'en-US',
  en_ZA: 'en-ZA',
  eo: 'eo',
  es: 'es-ES',
  fa: 'fa-IR',
  fr: 'fr-FR',
  ga: 'ga-IE',
  gl: 'gl-ES',
  it: 'it-IT',
  nl: 'nl-NL',
  pl: 'pl-PL',
  pt_BR: 'pt-BR',
  pt_PT: 'pt-PT',
  ro: 'ro-RO',
  ru: 'ru-RU',
  sk: 'sk-SK',
  sl: 'sl-SI',
  sv: 'sv-SE',
  tl: 'tl-PH',
  uk_UA: 'uk-UA',
}

// Regeln, die bei LaTeX-Quelltext vor allem Fehlalarme erzeugen.
const DISABLED_RULES = [
  'WHITESPACE_RULE',
  'UNPAIRED_BRACKETS',
  'EN_QUOTES',
  'TYPOGRAFISCHE_ANFUEHRUNGSZEICHEN',
].join(',')

const rateLimiter = new RateLimiter('languagetool-check', {
  points: 300,
  duration: 60,
})

function validAnnotation(annotation) {
  if (
    !Array.isArray(annotation) ||
    annotation.length === 0 ||
    annotation.length > MAX_SEGMENTS
  ) {
    return false
  }
  let length = 0
  for (const segment of annotation) {
    const { text, markup, interpretAs } = segment || {}
    if (typeof text === 'string') {
      length += text.length
    } else if (
      typeof markup === 'string' &&
      (interpretAs === undefined || typeof interpretAs === 'string')
    ) {
      length += markup.length
    } else {
      return false
    }
  }
  return length <= MAX_TEXT_LENGTH
}

async function check(req, res) {
  const baseUrl = process.env.LANGUAGETOOL_URL
  if (!baseUrl) return res.sendStatus(503)
  const { language, annotation } = req.body || {}
  const toolLanguage = Object.hasOwn(LANGUAGES, language)
    ? LANGUAGES[language]
    : null
  if (!toolLanguage || !validAnnotation(annotation)) {
    return res.sendStatus(400)
  }
  let response
  try {
    response = await fetch(`${baseUrl}/v2/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        language: toolLanguage,
        disabledRules: DISABLED_RULES,
        data: JSON.stringify({ annotation }),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    // Bewusst ohne Anfrage: Sie enthält den Dokumenttext.
    logger.warn({ errName: err.name }, 'languagetool not reachable')
    return res.sendStatus(503)
  }
  if (!response.ok) {
    logger.warn({ status: response.status }, 'languagetool request failed')
    return res.sendStatus(503)
  }
  const { matches } = await response.json()
  res.json({
    matches: matches.map(match => ({
      offset: match.offset,
      length: match.length,
      message: match.message,
      replacements: match.replacements
        .slice(0, MAX_REPLACEMENTS)
        .map(replacement => replacement.value),
      ruleId: match.rule.id,
      issueType: match.rule.issueType,
    })),
  })
}

export default {
  apply(webRouter) {
    webRouter.post(
      '/project/:Project_id/languagetool/check',
      AuthenticationController.requireLogin(),
      AuthorizationMiddleware.ensureUserCanReadProject,
      RateLimiterMiddleware.rateLimit(rateLimiter),
      expressify(check)
    )
  },
}
