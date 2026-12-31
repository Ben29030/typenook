import packageMapping from '../../services/web/app/src/Features/Metadata/packageMapping.mjs'

// Muster aus MetaHandler.mjs. Das Modul selbst hängt an MongoDB und lässt sich hier nicht laden.
const LABELS = [/\\label{(.{0,80}?)}/g, /\blabel={?(.{0,80}?)[\s},\]]/g]
const PACKAGES = [/^\\usepackage(?:\[.{0,80}?])?{(.{0,80}?)}/g, /^\\RequirePackage(?:\[.{0,80}?])?{(.{0,80}?)}/g]
const CLASS = /^\\documentclass(?:\[.{0,80}?])?{(.{0,80}?)}/

/** Marken und Pakete für die Vorschläge im Editor. */
export function docMetadata(content) {
  const meta = { labels: [], packages: {}, packageNames: [], documentClass: null }
  for (const raw of content.split('\n')) {
    const line = raw.replace(/(^|[^\\])%.*/, '$1')
    for (const pattern of LABELS) for (const [, label] of line.matchAll(pattern)) if (label.trim()) meta.labels.push(label.trim())
    for (const pattern of PACKAGES) {
      for (const [, names] of line.matchAll(pattern)) meta.packageNames.push(...names.split(',').map(n => n.trim()).filter(Boolean))
    }
    meta.documentClass ??= line.match(CLASS)?.[1] ?? null
  }
  for (const name of meta.packageNames) if (Object.hasOwn(packageMapping, name)) meta.packages[name] = packageMapping[name]
  return meta
}
