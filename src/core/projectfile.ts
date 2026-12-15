// The dashboard's placeholder: an empty file the full-page dashboard opens on (Orca shows plugin
// pages only as editors for a file). It lives in a hidden folder at the project root that is
// excluded from Git locally; its content is ignored and it sets no defaults.
export const DASHBOARD_DIR = '.openpbs'
/** The name the custom editor matches (orca-plugin.json `filenames`). */
export const DASHBOARD_NAME = 'dashboard.opbs'
/** Relative to the workspace root, with `/` as Orca expects. */
export const DASHBOARD_FILE = `${DASHBOARD_DIR}/${DASHBOARD_NAME}`
