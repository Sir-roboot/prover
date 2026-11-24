// Estilos de la vista de revisión. Sin recursos externos.

export const REVIEW_STYLES = `
  :root { color-scheme: light; font-family: system-ui, sans-serif; }
  body { margin: 0; padding: 24px; background: #f6f7f9; color: #17202a; }
  header, section { max-width: 1400px; margin: 0 auto 20px; background: #fff; border: 1px solid #dfe3e8; border-radius: 10px; padding: 18px 20px; }
  h1 { margin: 0 0 8px; font-size: 1.5rem; }
  h2 { margin: 0 0 10px; font-size: 1.15rem; }
  p, li { line-height: 1.45; }
  .muted { color: #5b6773; }
  .table-wrap { overflow: auto; border: 1px solid #dfe3e8; border-radius: 8px; }
  table { border-collapse: collapse; width: 100%; min-width: 1500px; font-size: 0.82rem; }
  th, td { border-bottom: 1px solid #e6e9ed; border-right: 1px solid #eef1f4; padding: 6px; vertical-align: top; text-align: left; }
  th { background: #eef2f7; position: sticky; top: 0; z-index: 1; }
  input[type="text"], input[type="number"], select { width: 100%; box-sizing: border-box; padding: 5px 6px; border: 1px solid #c8cfd6; border-radius: 5px; font: inherit; background: #fff; }
  select:disabled, input:disabled { background: #f1f3f5; }
  input[type="checkbox"] { width: 18px; height: 18px; }
  .raw { min-width: 220px; max-width: 320px; color: #33414f; white-space: pre-wrap; }
  button { background: #14532d; color: #fff; border: 0; border-radius: 6px; padding: 9px 14px; font: inherit; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: wait; }
  .row-actions { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin: 10px 0; }
  .status { min-height: 1.4em; color: #8a4b00; }
  .error { color: #a61b1b; }
  pre { background: #0f172a; color: #e2e8f0; padding: 14px; border-radius: 8px; overflow: auto; max-height: 520px; font-size: 0.8rem; }
  .pill { display: inline-block; background: #e8f4ec; color: #14532d; border-radius: 999px; padding: 2px 9px; margin: 0 6px 4px 0; font-size: 0.78rem; }
  .warn { background: #fff7e6; border-left: 4px solid #d97706; padding: 8px 12px; margin: 8px 0; }
  .limit { background: #f1f5f9; border-left: 4px solid #64748b; padding: 8px 12px; margin: 8px 0; }
  [hidden] { display: none !important; }
`;
