// Korrekturen und Programmname in der deutschen Übersetzung der gebauten Oberfläche. Greift beim Ausliefern, die Datei bleibt unverändert.
const TEXTS = {
  file_tree: 'Dateien',
  history_view_all: 'Alle',
  history_view_labels: 'Benannt',
  last_updated_date_by_x: '__lastUpdatedDate__',
  organize_tags: 'Stichwörter',
  overall_theme: 'Design',
  search_in_trashed_projects: 'Suche im Papierkorb…',
  tags: 'Stichwörter',
  trash: 'Papierkorb',
  trash_projects: 'In den Papierkorb verschieben',
  trashed_projects: 'Papierkorb',
}

export const correct = source => Object.entries(TEXTS).reduce((text, [key, value]) => text.replace(new RegExp(`(?<=[{,]"${key}":")[^"\\\\]*(?=")`), value), source.replaceAll('Ultraleaf', 'Typenook'))
