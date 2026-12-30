/* +++
ET.TypeScriptFile('🍃-5b453bf6a24fe65b852a',
  tag_=[],
  created=Time('2026-03-05 10:54:05 +0800')
)
+++ */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { marked } from 'marked';
import { CellResult } from './kernelManager';
import { RUNNABLE, RUNNABLE_FENCE } from './relocateBlock';
import { isZefDocument, isZefPythonFile, isZefRustFile } from './zefUtils';
import { stripFrontmatter, getDocumentSettings, updateDocumentSetting, parseDocumentFrontmatter, renderDocumentFrontmatter, ZefSettings } from './frontmatterParser';
import { ExcalidrawEditorPanel, generateExcalidrawUid } from './excalidrawEditorPanel';
import { generateNotebook, parseMarkdownCells, parsePythonCells, parsePythonLegacyCells } from './notebookExport';
import { detectFeatures, inlineKatexFonts, generateStandaloneHtml, embedRenderedBlocks, embedRenderedMermaid, SvelteBlockExport, HtmlExportInput } from './htmlExport';
import { TokoloshService, buildDataUri, buildPlaceholderDataUri, debugLog, extractFigureRefs } from './tokoloshService';
import { imageDimensionAttributes as zefImageDimensionAttributes, zefImageEmbedExtension } from './zefImageEmbed';
import { decodeObsidianImageData, obsidianImageEmbedExtension, renderMissingObsidianImageEmbed, resolveObsidianImagePath } from './obsidianImageEmbed';
import { convertZenSlides } from './slidesConverter';
import { openSlidesPanel } from './slidesPanel';
import { compileSvelteComponent } from './svelteExecutor';
import { loadZefSvelteComponent, resolveZefSvelteComponent } from './componentCatalog';
import { parseZenEntityToJson } from './zenEntityRenderer';
import { protectMath, restoreProtectedMath } from './mathProtection';
import { escapeKeepingEntities, safeLink, safeRawHtml, safeUrl } from './safeMarkdown';

marked.use({ extensions: [zefImageEmbedExtension, obsidianImageEmbedExtension] });

// Map of document URI string to its panel
const panels: Map<string, vscode.WebviewPanel> = new Map();
// Track which documents have an inline Excalidraw editor active (skip updatePreview while editing)
const inlineEditingDocs: Set<string> = new Set();
const svelteEmbedSources: Map<string, string> = new Map();
let onRunCodeCallback: ((code: string, blockId: number, language: string, documentUri: vscode.Uri) => void) | undefined;
let extensionPath: string | undefined;

export function setOnRunCode(callback: (code: string, blockId: number, language: string, documentUri: vscode.Uri) => void) {
    onRunCodeCallback = callback;
}

/**
 * Represents a parsed cell from a #%% delimited Python file.
 */
interface PyCell {
    type: 'code' | 'markdown';
    content: string;
}

/**
 * Determines if a cell contains only a triple-quoted string (markdown)
 * or actual code.
 * 
 * A markdown cell is one where the trimmed content starts and ends with
 * """ (or ''') with nothing else outside the quotes.
 * Also supports raw strings: r""" or r''' prefix.
 * 
 * Pure function: string in, PyCell out.
 */
function classifyPyCell(content: string): PyCell {
    const trimmed = content.trim();
    
    for (const quote of ['"""', "'''"]) {
        // Check for r-string prefix (r""" ... """ or r''' ... ''')
        const rPrefix = 'r' + quote;
        if (trimmed.startsWith(rPrefix) && trimmed.endsWith(quote) && trimmed.length > rPrefix.length + quote.length) {
            return {
                type: 'markdown',
                content: trimmed.slice(rPrefix.length, -3)
            };
        }
        // Check for regular triple-quoted string
        if (trimmed.startsWith(quote) && trimmed.endsWith(quote) && trimmed.length > 6) {
            return {
                type: 'markdown',
                content: trimmed.slice(3, -3)
            };
        }
    }
    
    return { type: 'code', content };
}

/**
 * Splits a Python file into cells delimited by #%% markers.
 * Content before the first #%% is included as a code cell.
 * 
 * Pure function: string in, PyCell[] out.
 */
function parsePyCells(source: string): PyCell[] {
    const lines = source.split('\n');
    const cells: PyCell[] = [];
    let currentLines: string[] = [];
    
    for (const line of lines) {
        // Match #%% or # %% (with optional whitespace between # and %%)
        if (/^#\s*%%/.test(line.trimStart())) {
            // Flush current cell
            if (currentLines.length > 0) {
                cells.push(classifyPyCell(currentLines.join('\n')));
            }
            currentLines = [];
        } else {
            currentLines.push(line);
        }
    }
    
    // Flush last cell
    if (currentLines.length > 0) {
        cells.push(classifyPyCell(currentLines.join('\n')));
    }
    
    return cells;
}

/**
 * Converts parsed Python cells to a markdown string.
 * Markdown cells are output as raw markdown.
 * Code cells are wrapped in ```python fenced blocks.
 * 
 * Pure function: PyCell[] in, string out.
 */
function pyCellsToMarkdown(cells: PyCell[]): string {
    return cells
        .filter(cell => cell.content.trim().length > 0)
        .map(cell => {
            if (cell.type === 'markdown') {
                return dedentText(cell.content) + '\n\n';
            } else {
                return '```python\n' + cell.content.trim() + '\n```\n\n';
            }
        })
        .join('');
}

/**
 * Converts Python source code to markdown for preview rendering.
 * 
 * Two modes:
 * 1. Cell mode (#%% delimiters): Cells containing only a triple-quoted string
 *    are rendered as markdown. All other cells as Python code blocks.
 * 2. Legacy mode ("""md markers): Segments between """md...""" are markdown.
 * 
 * Detects mode automatically: if any #%% line exists, uses cell mode.
 * 
 * @param pythonSource The Python file content
 * @returns Markdown string suitable for renderMarkdown()
 */
function convertPythonToMarkdown(pythonSource: string): string {
    // Cell mode: #%% delimited files
    if (/^#\s*%%/m.test(pythonSource)) {
        const cells = parsePyCells(pythonSource);
        return pyCellsToMarkdown(cells);
    }
    
    // Legacy mode: """md block parsing
    const lines = pythonSource.split('\n');
    const segments: Array<{type: 'code' | 'markdown', content: string[]}> = [];
    
    let currentType: 'code' | 'markdown' = 'code';
    let currentContent: string[] = [];
    
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        
        if (currentType === 'code') {
            // Check for """md or '''md at start of line (allowing leading whitespace)
            const trimmed = line.trimStart();
            if (trimmed.startsWith('"""md') || trimmed.startsWith("'''md")) {
                // Save current code segment if non-empty
                if (currentContent.some(l => l.trim())) {
                    segments.push({ type: 'code', content: currentContent });
                }
                currentContent = [];
                currentType = 'markdown';
                
                // If there's content after """md on same line, include it
                const quoteType = trimmed.startsWith('"""md') ? '"""md' : "'''md";
                const afterMarker = trimmed.substring(quoteType.length);
                if (afterMarker.trim()) {
                    currentContent.push(afterMarker);
                }
            } else {
                currentContent.push(line);
            }
        } else {
            // In markdown mode - look for closing """ or '''
            const closingIndex = line.indexOf('"""') !== -1 ? line.indexOf('"""') : line.indexOf("'''");
            if (closingIndex !== -1) {
                // Include content before the closing quotes
                const beforeClosing = line.substring(0, closingIndex);
                if (beforeClosing.trim()) {
                    currentContent.push(beforeClosing);
                }
                
                // Save markdown segment
                if (currentContent.length > 0) {
                    segments.push({ type: 'markdown', content: currentContent });
                }
                currentContent = [];
                currentType = 'code';
                
                // If there's code after """ on same line, include it
                const quoteType = line.indexOf('"""') !== -1 ? '"""' : "'''";
                const afterClosing = line.substring(closingIndex + 3);
                if (afterClosing.trim()) {
                    currentContent.push(afterClosing);
                }
            } else {
                currentContent.push(line);
            }
        }
    }
    
    // Don't forget the last segment
    if (currentContent.some(l => l.trim())) {
        segments.push({ type: currentType, content: currentContent });
    }
    
    // Convert segments to markdown
    let result = '';
    for (const segment of segments) {
        if (segment.type === 'markdown') {
            // Dedent to remove common leading whitespace (handles indented """md blocks)
            result += dedentText(segment.content.join('\n')) + '\n\n';
        } else {
            result += '```python\n' + segment.content.join('\n') + '\n```\n\n';
        }
    }
    
    return result;
}

/**
 * Converts Rust source code to markdown for preview rendering.
 * 
 * Segments marked with /*md ... * / are extracted as markdown.
 * All other code is wrapped in ```rust fenced blocks.
 * 
 * @param rustSource The Rust file content
 * @returns Markdown string suitable for renderMarkdown()
 */
function convertRustToMarkdown(rustSource: string): string {
    const segments: Array<{type: 'code' | 'markdown', content: string}> = [];
    
    let remaining = rustSource;
    let lastIndex = 0;
    
    // Match /*md ... */ blocks - don't consume whitespace after /*md so dedent works correctly
    const mdBlockRegex = /\/\*md([\s\S]*?)\*\//g;
    let match;
    
    while ((match = mdBlockRegex.exec(rustSource)) !== null) {
        // Add code before this match
        const codeBefore = rustSource.substring(lastIndex, match.index);
        if (codeBefore.trim()) {
            segments.push({ type: 'code', content: codeBefore });
        }
        
        // Add the markdown content (captured group 1)
        // Dedent to remove common leading whitespace (handles indented /*md blocks)
        const mdContent = dedentText(match[1]);
        if (mdContent.trim()) {
            segments.push({ type: 'markdown', content: mdContent.trim() });
        }
        
        lastIndex = match.index + match[0].length;
    }
    
    // Add remaining code after last match
    const codeAfter = rustSource.substring(lastIndex);
    if (codeAfter.trim()) {
        segments.push({ type: 'code', content: codeAfter });
    }
    
    // Convert segments to markdown
    let result = '';
    for (const segment of segments) {
        if (segment.type === 'markdown') {
            result += segment.content + '\n\n';
        } else {
            result += '```rust\n' + segment.content.trim() + '\n```\n\n';
        }
    }
    
    return result;
}

/**
 * Removes common leading whitespace from all lines of text.
 * Useful for dedenting markdown inside indented code blocks.
 */
function dedentText(text: string): string {
    const lines = text.split('\n');
    
    // Find minimum indentation from ALL non-empty lines
    let minIndent = Infinity;
    
    for (const line of lines) {
        if (line.trim().length > 0) {
            const indent = line.match(/^(\s*)/)?.[1].length || 0;
            minIndent = Math.min(minIndent, indent);
        }
    }
    
    if (minIndent === Infinity || minIndent === 0) {
        return text;
    }
    
    // Remove the common indentation from all lines
    return lines.map(line => {
        if (line.length >= minIndent) {
            return line.substring(minIndent);
        }
        return line;
    }).join('\n');
}

/**
 * Toggle a checkbox in the document by its index
 */
async function toggleCheckboxInDocument(document: vscode.TextDocument, checkboxIndex: number, checked: boolean): Promise<void> {
    const text = document.getText();
    const lines = text.split('\n');
    
    let currentIndex = 0;
    for (let lineNum = 0; lineNum < lines.length; lineNum++) {
        const line = lines[lineNum];
        // Match task list items: - [ ] or - [x] or * [ ] or * [x]
        const match = line.match(/^(\s*[-*]\s+)\[([ xX])\](.*)$/);
        if (match) {
            if (currentIndex === checkboxIndex) {
                // Found the checkbox to toggle
                const prefix = match[1];
                const suffix = match[3];
                const newMark = checked ? 'x' : ' ';
                const newLine = `${prefix}[${newMark}]${suffix}`;
                
                const edit = new vscode.WorkspaceEdit();
                const range = new vscode.Range(lineNum, 0, lineNum, line.length);
                edit.replace(document.uri, range, newLine);
                await vscode.workspace.applyEdit(edit);
                return;
            }
            currentIndex++;
        }
    }
}

/**
 * Update an Excalidraw code block in the document by its UID.
 * @param document The document to update
 * @param uid The unique ID of the excalidraw block (stored in the JSON data)
 * @param newContent The new JSON content
 * @returns true if the block was found and updated
 */
async function updateExcalidrawBlockByUid(document: vscode.TextDocument, uid: string, newContent: string): Promise<boolean> {
    const text = document.getText();
    
    // Find all excalidraw code blocks
    const excalidrawBlockRegex = /```excalidraw[^\n]*\n([\s\S]*?)```/gi;
    let match;
    
    while ((match = excalidrawBlockRegex.exec(text)) !== null) {
        const blockContent = match[1];
        
        // Try to parse the JSON to check for matching UID
        try {
            const data = JSON.parse(blockContent);
            if (data.uid === uid) {
                // Found the block with matching UID
                const blockStart = match.index;
                const blockEnd = match.index + match[0].length;
                
                // Extract the attributes from the original code fence (like width=wide)
                const firstLine = match[0].split('\n')[0];
                const attributes = firstLine.substring(3); // Remove the leading ```
                const newBlock = `\`\`\`${attributes}\n${newContent}\n\`\`\``;
                
                const edit = new vscode.WorkspaceEdit();
                const startPos = document.positionAt(blockStart);
                const endPos = document.positionAt(blockEnd);
                edit.replace(document.uri, new vscode.Range(startPos, endPos), newBlock);
                await vscode.workspace.applyEdit(edit);
                return true;
            }
        } catch (e) {
            // Invalid JSON, skip this block
            continue;
        }
    }
    
    return false;
}

export function getCurrentDocumentUri(): vscode.Uri | undefined {
    // Return the URI of the first panel's document (for backwards compatibility)
    const firstKey = panels.keys().next().value;
    return firstKey ? vscode.Uri.parse(firstKey) : undefined;
}

/**
 * Get the panel for a specific document, if it exists
 */
function getPanelForDocument(uri: vscode.Uri): vscode.WebviewPanel | undefined {
    return panels.get(uri.toString());
}

/**
 * Get or create a panel for the current document
 */
export function createPreviewPanel(context: vscode.ExtensionContext): vscode.WebviewPanel | undefined {
    const editor = vscode.window.activeTextEditor;
    
    if (!editor || !isZefDocument(editor.document)) {
        const config = vscode.workspace.getConfiguration('zef');
        const treatAllMd = config.get<boolean>('treatAllMarkdownAsZef', false);
        if (!treatAllMd && editor?.document.fileName.endsWith('.md')) {
            vscode.window.showWarningMessage('Zef: Enable "Treat All Markdown as Zef" in settings to preview .md files');
        } else {
            vscode.window.showWarningMessage('Zef: Open a .zef.md file first');
        }
        return undefined;
    }
    
    const docUri = editor.document.uri;
    const docKey = docUri.toString();
    
    // Check if panel already exists for this document
    const existingPanel = panels.get(docKey);
    if (existingPanel) {
        existingPanel.reveal(vscode.ViewColumn.Two);
        updatePreview(editor.document);
        return existingPanel;
    }
    
    // Create new panel for this document
    const fileName = path.basename(editor.document.fileName, '.zef.md');
    const panelTitle = `${fileName} - Zef View`;
    
    // Store extension path for use in webview
    extensionPath = context.extensionPath;
    
    // Get local resource roots (workspace folders)
    const localResourceRoots: vscode.Uri[] = [];
    if (vscode.workspace.workspaceFolders) {
        for (const folder of vscode.workspace.workspaceFolders) {
            localResourceRoots.push(folder.uri);
        }
    }
    // Also add the current document's folder if available
    const docDir = vscode.Uri.joinPath(docUri, '..');
    localResourceRoots.push(docDir);
    
    // Add extension assets folder for mermaid.js
    const extensionAssetsUri = vscode.Uri.file(path.join(context.extensionPath, 'assets'));
    localResourceRoots.push(extensionAssetsUri);

    const panel = vscode.window.createWebviewPanel(
        'zefView',
        panelTitle,
        vscode.ViewColumn.Two,
        {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: localResourceRoots,
        }
    );
    
    // Store the document URI in the panel for later reference
    (panel as any)._zefDocumentUri = docUri;
    
    // Add to map
    panels.set(docKey, panel);

    panel.onDidDispose(() => {
        panels.delete(docKey);
    });
    
    // Handle messages from the webview
    panel.webview.onDidReceiveMessage(async message => {
        if (message.type === 'runCode' && onRunCodeCallback) {
            // Pass the document URI so the callback knows which document initiated the run
            onRunCodeCallback(message.code, message.blockId, message.language || 'python', docUri);
        } else if (message.type === 'compileZefSvelteEmbed') {
            const hash = String(message.hash || '');
            const source = svelteEmbedSources.get(hash);
            const result = source && extensionPath
                ? await compileSvelteComponent(source, extensionPath)
                : { success: false, error: 'Stored Svelte source is unavailable. Refresh the preview and try again.', compileTime: '0' };
            await panel.webview.postMessage({ type: 'zefSvelteEmbedResult', hash, result });
        } else if (message.type === 'scrollToSource') {
            // Navigate editor to the source line
            const line = message.line;
            const range = new vscode.Range(line, 0, line, 0);
            // Open the source document (handles case where webview has focus and activeTextEditor is undefined)
            const doc = await vscode.workspace.openTextDocument(docUri);
            const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One, false);
            editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
            editor.selection = new vscode.Selection(line, 0, line, 0);
        } else if (message.type === 'toggleCheckbox') {
            // Toggle a checkbox in the source document
            const docUri = docKey;
            const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === docUri);
            if (document) {
                await toggleCheckboxInDocument(document, message.index, message.checked);
            }
        } else if (message.type === 'updateSetting') {
            // Update a setting in the document's frontmatter
            const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === docKey);
            if (document) {
                const currentText = document.getText();
                const newText = updateDocumentSetting(currentText, message.setting, message.value);
                
                if (newText !== currentText) {
                    const edit = new vscode.WorkspaceEdit();
                    const fullRange = new vscode.Range(
                        document.positionAt(0),
                        document.positionAt(currentText.length)
                    );
                    edit.replace(document.uri, fullRange, newText);
                    await vscode.workspace.applyEdit(edit);
                }
            }
        } else if (message.type === 'exportMermaidSvg') {
            // Export mermaid diagram as SVG file
            const svgContent = message.svgContent;
            if (svgContent) {
                // Get the document folder for default save location
                const docFolder = path.dirname(docUri.fsPath);
                const defaultUri = vscode.Uri.file(path.join(docFolder, 'mermaid-diagram.svg'));
                
                const saveUri = await vscode.window.showSaveDialog({
                    defaultUri: defaultUri,
                    filters: { 'SVG Image': ['svg'] },
                    title: 'Export Mermaid Diagram as SVG'
                });
                
                if (saveUri) {
                    await vscode.workspace.fs.writeFile(saveUri, Buffer.from(svgContent, 'utf8'));
                    vscode.window.showInformationMessage(`Saved diagram to ${path.basename(saveUri.fsPath)}`);
                }
            }
        } else if (message.type === 'exportToJupyter') {
            // Export current document as Jupyter Notebook
            const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === docKey);
            if (document) {
                const text = document.getText();
                const isPy = isZefPythonFile(document);
                
                let cells;
                if (isPy) {
                    // Python file: check for #%% cells vs """md blocks
                    if (/^#\s*%%/m.test(text)) {
                        cells = parsePythonCells(text);
                    } else {
                        cells = parsePythonLegacyCells(text);
                    }
                } else {
                    // Markdown file: strip frontmatter, parse into cells
                    const stripped = stripFrontmatter(text);
                    cells = parseMarkdownCells(stripped);
                }
                
                const notebookJson = generateNotebook(cells);
                const docFolder = path.dirname(docUri.fsPath);
                const baseName = path.basename(docUri.fsPath).replace(/\.(py|zef\.md|md)$/, '');
                const defaultUri = vscode.Uri.file(path.join(docFolder, baseName + '.ipynb'));
                
                const saveUri = await vscode.window.showSaveDialog({
                    defaultUri: defaultUri,
                    filters: { 'Jupyter Notebook': ['ipynb'] },
                    title: 'Export as Jupyter Notebook'
                });
                
                if (saveUri) {
                    await vscode.workspace.fs.writeFile(saveUri, Buffer.from(notebookJson, 'utf8'));
                    vscode.window.showInformationMessage(`Exported notebook to ${path.basename(saveUri.fsPath)}`);
                }
            }
        } else if (message.type === 'exportToHtml') {
            // Export current document preview as a self-contained HTML file
            const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === docKey);
            if (document) {
                const text = document.getText();
                const isPy = isZefPythonFile(document);
                const documentFrontmatter = isPy || isZefRustFile(document)
                    ? null
                    : parseDocumentFrontmatter(text);
                
                // Build svelte export selections from webview data
                const svelteExports: Record<number, SvelteBlockExport> = {};
                if (message.svelteSelections) {
                    for (const [id, sel] of Object.entries(message.svelteSelections as Record<string, any>)) {
                        svelteExports[Number(id)] = {
                            mode: sel.mode as 'source' | 'rendered' | 'both',
                            renderedHtml: sel.renderedHtml,
                        };
                    }
                }
                
                // Convert to markdown and strip output blocks (same as preview pipeline)
                const markdown = isPy
                    ? convertPythonToMarkdown(text)
                    : stripFrontmatter(text);
                const cleanMarkdown = isPy ? markdown : markdown
                    .replace(/\n````(?:Result|Output)\s*\n[\s\S]*?````/g, '')
                    .replace(/\n````Side Effects\s*\n[\s\S]*?````/g, '')
                    .replace(/\n````rendered-html\s*\n[\s\S]*?````/g, '');
                
                // Render to HTML (reuse the same function the preview uses)
                let renderedHtml = renderMarkdown(cleanMarkdown);
                
                // Post-process: embed Svelte outputs and HTML blocks as iframes
                renderedHtml = embedRenderedBlocks(renderedHtml, svelteExports);

                // Mermaid is already rendered in the webview. Embed those SVGs so
                // exported HTML stays self-contained without the 3.3 MB runtime.
                const mermaidExport = embedRenderedMermaid(renderedHtml, message.mermaidSvgs || []);
                renderedHtml = renderDocumentFrontmatter(documentFrontmatter) + mermaidExport.html;
                
                // Detect which libraries are needed
                const features = detectFeatures(cleanMarkdown);
                const needsMermaidRuntime = features.usesMermaid && mermaidExport.renderedCount !== mermaidExport.totalCount;
                
                // Read asset files only if needed (side effects at the edge)
                const widthPercent = vscode.workspace.getConfiguration('zef').get('viewWidthPercent', 100) as number;
                const maxWidth = Math.round(680 * widthPercent / 100);
                
                const input: HtmlExportInput = {
                    renderedHtml,
                    title: path.basename(document.uri.fsPath),
                    maxWidth,
                    usesLatex: features.usesLatex,
                    usesMermaid: needsMermaidRuntime,
                };
                
                if (extensionPath) {
                    const assetsDir = path.join(extensionPath, 'assets');
                    const fs = require('fs') as typeof import('fs');
                    
                    if (needsMermaidRuntime) {
                        input.mermaidJs = fs.readFileSync(path.join(assetsDir, 'mermaid.min.js'), 'utf8');
                    }
                    
                    if (features.usesLatex) {
                        let katexCss = fs.readFileSync(path.join(assetsDir, 'katex.min.css'), 'utf8');
                        input.katexJs = fs.readFileSync(path.join(assetsDir, 'katex.min.js'), 'utf8');
                        input.katexAutoRenderJs = fs.readFileSync(path.join(assetsDir, 'katex-auto-render.min.js'), 'utf8');
                        
                        // Inline font files as base64 data URIs
                        const fontsDir = path.join(assetsDir, 'fonts');
                        const fontFiles = new Map<string, Buffer>();
                        for (const f of fs.readdirSync(fontsDir)) {
                            if (f.endsWith('.woff2')) {
                                fontFiles.set(f, fs.readFileSync(path.join(fontsDir, f)));
                            }
                        }
                        input.katexCss = inlineKatexFonts(katexCss, fontFiles);
                    }
                }
                
                const htmlContent = generateStandaloneHtml(input);
                const docFolder = path.dirname(docUri.fsPath);
                const baseName = path.basename(docUri.fsPath).replace(/\.(py|zef\.md|md)$/, '');
                const defaultUri = vscode.Uri.file(path.join(docFolder, baseName + '.html'));
                
                const saveUri = await vscode.window.showSaveDialog({
                    defaultUri: defaultUri,
                    filters: { 'HTML': ['html'] },
                    title: 'Export as HTML'
                });
                
                if (saveUri) {
                    await vscode.workspace.fs.writeFile(saveUri, Buffer.from(htmlContent, 'utf8'));
                    vscode.window.showInformationMessage(`Exported HTML to ${path.basename(saveUri.fsPath)}`);
                }
            }
        } else if (message.type === 'renderSlides') {
            const result = await convertZenSlides(String(message.source ?? ''));
            if (!result.ok) {
                await panel.webview.postMessage({ type: 'slidesRendered', requestId: message.requestId, error: result.message });
            } else {
                const runtimeHtml = await fs.promises.readFile(path.join(context.extensionPath, 'slides-runtime', 'compiled.html'), 'utf8');
                await panel.webview.postMessage({ type: 'slidesRendered', requestId: message.requestId, deck: result.deck, runtimeHtml });
            }
        } else if (message.type === 'openSlidesPanel') {
            const targetDocument = vscode.workspace.textDocuments.find(item => item.uri.toString() === docKey);
            if (targetDocument) await openSlidesPanel(context, targetDocument);
        } else if (message.type === 'openMermaidPanel') {
            openMermaidFullPanel(message.svg);
        } else if (message.type === 'openSveltePanel') {
            // Cache HTML from the webview if provided (for persisted rendered output)
            if (message.html) {
                svelteHtmlCache.set(svelteBlockKey(docUri, message.blockId), message.html);
            }
            openSvelteFullPanel(docUri, message.blockId);
        } else if (message.type === 'openExcalidrawEditor') {
            // Open the Excalidraw editor panel
            if (extensionPath) {
                const extensionUri = vscode.Uri.file(extensionPath);
                let excalidrawData = message.data as { uid?: string; [key: string]: unknown };
                
                // Ensure the data has a unique ID
                let uid = excalidrawData.uid;
                if (!uid) {
                    // Generate a new UID
                    uid = generateExcalidrawUid();
                    excalidrawData = { ...excalidrawData, uid };
                    
                    // Update the document with the new UID before opening editor
                    const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === docKey);
                    if (document && message.blockId) {
                        // We need to update by index first since it doesn't have a UID yet
                        const idMatch = message.blockId.match(/^excalidraw-(\d+)$/);
                        if (idMatch) {
                            const targetIndex = parseInt(idMatch[1], 10);
                            const text = document.getText();
                            const excalidrawBlockRegex = /```excalidraw[^\n]*\n([\s\S]*?)```/gi;
                            let match;
                            let blockIndex = 0;
                            
                            while ((match = excalidrawBlockRegex.exec(text)) !== null) {
                                if (blockIndex === targetIndex) {
                                    const blockStart = match.index;
                                    const blockEnd = match.index + match[0].length;
                                    const firstLine = match[0].split('\n')[0];
                                    const attributes = firstLine.substring(3);
                                    const newJson = JSON.stringify(excalidrawData, null, 2);
                                    const newBlock = `\`\`\`${attributes}\n${newJson}\n\`\`\``;
                                    
                                    const edit = new vscode.WorkspaceEdit();
                                    const startPos = document.positionAt(blockStart);
                                    const endPos = document.positionAt(blockEnd);
                                    edit.replace(document.uri, new vscode.Range(startPos, endPos), newBlock);
                                    await vscode.workspace.applyEdit(edit);
                                    break;
                                }
                                blockIndex++;
                            }
                        }
                    }
                }
                
                // Open the editor panel with the UID
                ExcalidrawEditorPanel.open(
                    extensionUri,
                    excalidrawData,
                    uid,
                    docUri,
                    async (savedUid: string, updatedData: object) => {
                        // Update the excalidraw code block in the document by UID
                        const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === docKey);
                        if (document) {
                            const newJson = JSON.stringify(updatedData, null, 2);
                            const updated = await updateExcalidrawBlockByUid(document, savedUid, newJson);
                            if (updated) {
                                // Manually refresh the preview
                                const updatedDoc = vscode.workspace.textDocuments.find(d => d.uri.toString() === docKey);
                                if (updatedDoc) {
                                    updatePreview(updatedDoc);
                                }
                            }
                        }
                    }
                );
            }
        } else if (message.type === 'enterInlineEdit') {
            inlineEditingDocs.add(docKey);
        } else if (message.type === 'exitInlineEdit') {
            inlineEditingDocs.delete(docKey);
        } else if (message.type === 'saveInlineExcalidraw') {
            // Clear inline editing flag BEFORE saving so the updatePreview triggered
            // by the document change is not skipped
            inlineEditingDocs.delete(docKey);
            // Save inline editor changes to the document
            const excalidrawData = message.data as { uid?: string; [key: string]: unknown };
            const blockId = message.blockId as string;
            const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === docKey);
            if (document && blockId) {
                let uid = excalidrawData.uid;

                // If no UID, generate one and include it
                if (!uid) {
                    uid = generateExcalidrawUid();
                    excalidrawData.uid = uid;
                }

                const idMatch = blockId.match(/^excalidraw-(\d+)$/);
                if (idMatch) {
                    const targetIndex = parseInt(idMatch[1], 10);
                    const text = document.getText();
                    const excalidrawBlockRegex = /```excalidraw[^\n]*\n([\s\S]*?)```/gi;
                    let match;
                    let blockIndex = 0;

                    while ((match = excalidrawBlockRegex.exec(text)) !== null) {
                        if (blockIndex === targetIndex) {
                            const blockStart = match.index;
                            const blockEnd = match.index + match[0].length;
                            const firstLine = match[0].split('\n')[0];
                            const attributes = firstLine.substring(3);
                            const newJson = JSON.stringify(excalidrawData, null, 2);
                            const newBlock = `\`\`\`${attributes}\n${newJson}\n\`\`\``;

                            const edit = new vscode.WorkspaceEdit();
                            const startPos = document.positionAt(blockStart);
                            const endPos = document.positionAt(blockEnd);
                            edit.replace(document.uri, new vscode.Range(startPos, endPos), newBlock);
                            await vscode.workspace.applyEdit(edit);

                            // Refresh preview with new content
                            const updatedDoc = vscode.workspace.textDocuments.find(d => d.uri.toString() === docKey);
                            if (updatedDoc) {
                                updatePreview(updatedDoc);
                            }
                            break;
                        }
                        blockIndex++;
                    }
                }
            }
        } else if (message.type === 'openWikiLink') {
            // Resolve and open an Obsidian-style [[wiki link]]
            const target = message.target as string;
            if (target) {
                resolveAndOpenWikiLink(target, context, docUri);
            }
        }
    });

    updatePreview(editor.document);

    return panel;
}

/**
 * Resolve an Obsidian-style wiki link target to a file and open it with preview.
 * First checks sibling files in the same directory as the source document,
 * then falls back to workspace-wide search.
 */
async function resolveAndOpenWikiLink(pageName: string, context: vscode.ExtensionContext, sourceDocUri?: vscode.Uri) {
    const fs = vscode.workspace.fs;
    const candidates: string[] = [`${pageName}.zef.md`, `${pageName}.md`];
    let targetUri: vscode.Uri | undefined;

    // First: check sibling files in the same directory as the source document
    if (sourceDocUri) {
        const docDir = vscode.Uri.joinPath(sourceDocUri, '..');
        for (const candidate of candidates) {
            const candidateUri = vscode.Uri.joinPath(docDir, candidate);
            try {
                await fs.stat(candidateUri);
                targetUri = candidateUri;
                break;
            } catch {
                // File doesn't exist, try next
            }
        }
    }

    // Fallback: search workspace
    if (!targetUri) {
        // Use findFiles with a glob that escapes special characters
        for (const ext of ['.zef.md', '.md']) {
            const pattern = `**/${pageName}${ext}`;
            const found = await vscode.workspace.findFiles(pattern, '**/node_modules/**', 1);
            if (found.length > 0) {
                targetUri = found[0];
                break;
            }
        }
    }

    if (!targetUri) {
        vscode.window.showWarningMessage(`Wiki link target not found: "${pageName}"`);
        return;
    }

    // Open the source document in column 1
    const doc = await vscode.workspace.openTextDocument(targetUri);
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);

    // Open preview panel (createPreviewPanel reads activeTextEditor)
    createPreviewPanel(context);
}

export async function updatePreview(document: vscode.TextDocument) {
    const docKey = document.uri.toString();
    const panel = panels.get(docKey);

    if (!panel) {
        return;
    }

    // Skip re-render while an inline Excalidraw editor is active
    if (inlineEditingDocs.has(docKey)) {
        return;
    }

    let text = document.getText();
    
    // For Python files, convert to markdown representation first
    const isPythonFile = isZefPythonFile(document);
    const isRustFile = isZefRustFile(document);
    const documentFrontmatter = (isPythonFile || isRustFile) ? null : parseDocumentFrontmatter(text);
    if (isPythonFile) {
        text = convertPythonToMarkdown(text);
    } else if (isRustFile) {
        text = convertRustToMarkdown(text);
    }
    
    // Extract existing Result, Side Effects, and rendered-html blocks before removing them
    const existingResults: { [blockId: number]: string } = {};
    const existingSideEffects: { [blockId: number]: string } = {};
    const existingRenderedHtml: { [blockId: number]: string } = {};
    const existingFigures: { [blockId: number]: string[] } = {};
    const existingFigureData: { [blockId: number]: string[] } = {};
    let codeBlockIndex = 0;
    
    // Find all executable code blocks and their associated output blocks
    // This includes Python, Rust, JS/TS (with Result/Side Effects) and Svelte (with rendered-html)
    // Case-insensitive to support Python, PYTHON, Svelte, SVELTE, etc.
    const codeBlockRegex = new RegExp('```(?:' + RUNNABLE_FENCE + ')\\s*\\n[\\s\\S]*?```(\\s*\\n````(?:Result|Output)\\s*\\n([\\s\\S]*?)````)?(\\s*\\n````Side Effects\\s*\\n([\\s\\S]*?)````)?(\\s*\\n````rendered-html\\s*\\n([\\s\\S]*?)````)?', 'gi');
    let match;
    while ((match = codeBlockRegex.exec(text)) !== null) {
        codeBlockIndex++;
        if (match[2]) {  // Has Result block
            existingResults[codeBlockIndex] = match[2].trim();
        }
        if (match[4]) {  // Has Side Effects block
            existingSideEffects[codeBlockIndex] = match[4].trim();
        }
        if (match[6]) {  // Has rendered-html block
            existingRenderedHtml[codeBlockIndex] = match[6].trim();
        }
    }
    
    // Resolve matplotlib figure hashes from side effects
    const service = TokoloshService.getInstance();
    for (const [blockIdStr, seText] of Object.entries(existingSideEffects)) {
        const figRefs = extractFigureRefs(seText);
        if (figRefs.length > 0) {
            const dataUris: string[] = [];
            const dataTexts: string[] = [];
            for (const ref of figRefs) {
                try {
                    const dataUri = await service.resolveImage(ref.type, ref.hash);
                    if (dataUri) {
                        dataUris.push(dataUri);
                        dataTexts.push(`ET.MatplotlibFigurePrinted(${ref.type}('${ref.hash}'))`);
                    }
                } catch (e: any) {
                    // figure resolution failed silently
                }
            }
            if (dataUris.length > 0) {
                existingFigures[Number(blockIdStr)] = dataUris;
                existingFigureData[Number(blockIdStr)] = dataTexts;
            }
        }
    }
    
    // Compute source line numbers for all fenced code blocks (for "Jump to Source" context menu)
    const blockSourceLines: number[] = [];
    const originalText = document.getText();
    const srcLines = originalText.split('\n');
    let inFencedBlock = false;
    for (let i = 0; i < srcLines.length; i++) {
        const trimmed = srcLines[i].trimStart();
        if (trimmed.startsWith('```') && !trimmed.startsWith('````')) {
            if (!inFencedBlock) {
                blockSourceLines.push(i);
                inFencedBlock = true;
            } else {
                inFencedBlock = false;
            }
        }
    }

    // Remove Result, Side Effects, and rendered-html blocks for rendering
    // Also strip frontmatter block if present (not needed for Python/Rust files already converted)
    const cleanText = (isPythonFile || isRustFile) ? text : stripFrontmatter(text)
        .replace(/\n````(?:Result|Output)\s*\n[\s\S]*?````/g, '')
        .replace(/\n````Side Effects\s*\n[\s\S]*?````/g, '')
        .replace(/\n````rendered-html\s*\n[\s\S]*?````/g, '');
    
    let html = renderDocumentFrontmatter(documentFrontmatter) + renderMarkdown(cleanText);
    
    // Resolve typed Zef embeds before wrapping ordinary images.
    html = await resolveZefSvelteEmbeds(html);
    html = await resolveZefEntityRenders(html);
    html = await resolveZefImageEmbeds(html);

    // Convert relative image paths to webview URIs and add image controls.
    const docDir = path.dirname(document.uri.fsPath);
    html = convertImagePaths(html, docDir, panel.webview);
    
    // Get mermaid script URI if extension path is available
    let mermaidUri = '';
    let katexCssUri = '';
    let katexJsUri = '';
    let katexAutoRenderUri = '';
    let katexFontsUri = '';
    let excalidrawEditorJsUri = '';
    let excalidrawEditorCssUri = '';
    let excalidrawEditorBaseUri = '';
    if (extensionPath) {
        const mermaidPath = vscode.Uri.file(path.join(extensionPath, 'assets', 'mermaid.min.js'));
        mermaidUri = panel.webview.asWebviewUri(mermaidPath).toString();

        // KaTeX assets for LaTeX math rendering
        const katexCssPath = vscode.Uri.file(path.join(extensionPath, 'assets', 'katex.min.css'));
        katexCssUri = panel.webview.asWebviewUri(katexCssPath).toString();
        const katexJsPath = vscode.Uri.file(path.join(extensionPath, 'assets', 'katex.min.js'));
        katexJsUri = panel.webview.asWebviewUri(katexJsPath).toString();
        const katexAutoRenderPath = vscode.Uri.file(path.join(extensionPath, 'assets', 'katex-auto-render.min.js'));
        katexAutoRenderUri = panel.webview.asWebviewUri(katexAutoRenderPath).toString();
        // Fonts directory URI for CSS font-face resolution
        const katexFontsPath = vscode.Uri.file(path.join(extensionPath, 'assets', 'fonts'));
        katexFontsUri = panel.webview.asWebviewUri(katexFontsPath).toString();

        // Excalidraw inline editor assets
        const editorDir = vscode.Uri.file(path.join(extensionPath, 'assets', 'excalidraw-editor'));
        excalidrawEditorJsUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(editorDir, 'excalidraw-editor.js')).toString();
        excalidrawEditorCssUri = panel.webview.asWebviewUri(vscode.Uri.joinPath(editorDir, 'index.css')).toString();
        excalidrawEditorBaseUri = panel.webview.asWebviewUri(editorDir).toString();
    }
    
    // Get document settings from frontmatter
    const documentSettings = getDocumentSettings(text);
    
    const webviewHtml = getWebviewContent(html, existingResults, existingSideEffects, mermaidUri, existingRenderedHtml, documentSettings, katexCssUri, katexJsUri, katexAutoRenderUri, katexFontsUri, excalidrawEditorJsUri, excalidrawEditorCssUri, excalidrawEditorBaseUri, blockSourceLines, existingFigures, existingFigureData);
    const scriptError = validateInlineWebviewScripts(webviewHtml);
    if (scriptError) {
        console.error('Zef preview generated invalid JavaScript:', scriptError);
        panel.webview.html = `<!doctype html><html><body style="background:#0a0a0a;color:#fb7185;font:14px system-ui;padding:24px"><h2>Zef preview failed to initialize</h2><pre style="white-space:pre-wrap">${escapeHtmlForError(scriptError)}</pre></body></html>`;
        return;
    }
    panel.webview.html = webviewHtml;
}

function escapeHtmlForError(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function validateInlineWebviewScripts(html: string): string | null {
    const scriptPattern = /<script([^>]*)>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;
    let inlineIndex = 0;
    while ((match = scriptPattern.exec(html)) !== null) {
        if (/\bsrc\s*=/.test(match[1]) || !match[2].trim()) continue;
        inlineIndex += 1;
        try {
            new Function(match[2]);
        } catch (error: any) {
            return `Inline script ${inlineIndex} is invalid: ${error?.message ?? String(error)}`;
        }
    }
    return null;
}

/**
 * Refresh all open preview panels (e.g., when settings change)
 */
export function refreshAllPanels(): void {
    for (const [docUri, _panel] of panels) {
        const document = vscode.workspace.textDocuments.find(d => d.uri.toString() === docUri);
        if (document) {
            updatePreview(document);
        }
    }
}

/**
 * Get the panel for the active editor's document (if exists)
 */
export function getPanel(): vscode.WebviewPanel | undefined {
    const editor = vscode.window.activeTextEditor;
    if (editor) {
        return panels.get(editor.document.uri.toString());
    }
    // Return first panel as fallback
    return panels.values().next().value;
}

/**
 * Get panel for a specific document URI
 */
export function getPanelForUri(uri: vscode.Uri): vscode.WebviewPanel | undefined {
    return panels.get(uri.toString());
}

export function scrollPreviewToLine(line: number) {
    const panel = getPanel();
    if (panel) {
        panel.webview.postMessage({ type: 'scrollToLine', line: line });
    }
}

export function sendCellResult(blockId: number, result: CellResult, documentUri: vscode.Uri) {
    // The page writes figures into HTML. An invalid one becomes an empty image, so that the others keep their index.
    const figures = result.figures?.map(f => buildDataUri(f.mime, f.data) ? f : { mime: 'image/png', data: '' });
    getPanelForUri(documentUri)?.webview.postMessage({ type: 'cellResult', blockId, result: { ...result, figures } });
}

export interface SvelteErrorDetails {
    line?: number;
    column?: number;
    endLine?: number;
    endColumn?: number;
    frame?: string;
    code?: string;
}

export interface SvelteResult {
    success: boolean;
    html?: string;
    error?: string;
    errorDetails?: SvelteErrorDetails;
    compileTime: string;
}

// Cache last compiled HTML per document+block for opening in full panel
const svelteHtmlCache: Map<string, string> = new Map();

function svelteBlockKey(documentUri: vscode.Uri | undefined, blockId: number): string {
    return `${documentUri?.toString() || 'default'}:${blockId}`;
}

// Content-hash-based compilation store (session-local, position-independent)
// Maps sourceHash → { sourceHash, renderedHtml, renderedHtmlHash }
interface SvelteCompilationEntry {
    sourceHash: string;
    renderedHtml: string;
    renderedHtmlHash: string;
}

const svelteCompilationStore = new Map<string, SvelteCompilationEntry>();

function contentHash(text: string): string {
    return require('crypto').createHash('sha256').update(text.trim()).digest('hex');
}

export function sendSvelteResult(blockId: number, result: SvelteResult, documentUri: vscode.Uri, sourceCode?: string) {
    // Cache successful HTML for full panel viewing
    if (result.success && result.html) {
        svelteHtmlCache.set(svelteBlockKey(documentUri, blockId), result.html);
        // Also update any open full panel for this block
        updateSvelteFullPanel(documentUri, blockId, result.html);

        // Store in content-hash-based compilation store (position-independent)
        if (sourceCode) {
            const sourceHash = contentHash(sourceCode);
            const renderedHtmlHash = contentHash(result.html);
            svelteCompilationStore.set(sourceHash, { sourceHash, renderedHtml: result.html, renderedHtmlHash });
        }
    }

    const panel = getPanelForUri(documentUri);
    if (panel) {
        panel.webview.postMessage({
            type: 'svelteResult',
            blockId: blockId,
            result: result
        });
    }
}

// Svelte full panels
const svelteFullPanels: Map<string, vscode.WebviewPanel> = new Map();

/** The component runs in a frame of its own, without access to the webview. */
function svelteFullPage(html: string): string {
    return `<!DOCTYPE html>
<style>html, body, iframe { display: block; width: 100%; height: 100%; margin: 0; padding: 0; border: 0; }</style>
<iframe sandbox="allow-scripts" srcdoc="${html.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>`;
}

function openSvelteFullPanel(documentUri: vscode.Uri | undefined, blockId: number) {
    const key = svelteBlockKey(documentUri, blockId);

    // If panel already open, reveal it
    const existing = svelteFullPanels.get(key);
    if (existing) {
        existing.reveal(vscode.ViewColumn.Two);
        return;
    }

    const cachedHtml = svelteHtmlCache.get(key);
    if (!cachedHtml) {
        vscode.window.showWarningMessage('Compile the Svelte component first before opening in a full panel.');
        return;
    }

    const panel = vscode.window.createWebviewPanel(
        'svelteFullPanel',
        `Svelte Component #${blockId}`,
        vscode.ViewColumn.Two,
        {
            enableScripts: true,
            retainContextWhenHidden: true,
        }
    );

    panel.webview.html = svelteFullPage(cachedHtml);
    svelteFullPanels.set(key, panel);

    panel.onDidDispose(() => {
        svelteFullPanels.delete(key);
    });
}

function updateSvelteFullPanel(documentUri: vscode.Uri | undefined, blockId: number, html: string) {
    const key = svelteBlockKey(documentUri, blockId);
    const panel = svelteFullPanels.get(key);
    if (panel) {
        panel.webview.html = svelteFullPage(html);
    }
}

// Mermaid full panel
let mermaidPanelCount = 0;

function openMermaidFullPanel(svg: string) {
    mermaidPanelCount++;
    const panel = vscode.window.createWebviewPanel(
        'mermaidFullPanel',
        `Mermaid Diagram`,
        vscode.ViewColumn.Two,
        {
            enableScripts: false,
            retainContextWhenHidden: true,
        }
    );

    panel.webview.html = `<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <style>
        body {
            margin: 0;
            padding: 24px;
            background: #1e1e1e;
            display: flex;
            justify-content: center;
            align-items: flex-start;
            min-height: 100vh;
        }
        svg {
            max-width: 100%;
            height: auto;
        }
    </style>
</head>
<body>
    ${svg}
</body>
</html>`;
}

/**
 * Preserve multiple blank lines in markdown for Obsidian-style rendering.
 * Standard markdown collapses 2+ blank lines into a single paragraph break.
 * This function converts extra blank lines to <div class="blank-line"> elements
 * that can be styled to show visual spacing.
 * 
 * Code blocks (fenced with 3+ backticks) are preserved unchanged.
 */
function preserveBlankLines(markdown: string): string {
    const lines = markdown.split('\n');
    const result: string[] = [];
    let inCodeBlock = false;
    let codeBlockFence = '';
    let blankLineCount = 0;
    
    for (const line of lines) {
        // Check for code block fence (3+ backticks)
        const fenceMatch = line.match(/^(`{3,})/);
        
        if (fenceMatch) {
            if (!inCodeBlock) {
                // Before entering code block, output any accumulated blank lines
                if (blankLineCount > 0) {
                    result.push('');
                    // The first blank line is normal Markdown separation. Only
                    // preserve additional blank lines as visible spacing.
                    for (let i = 1; i < blankLineCount; i++) {
                        result.push('<div class="blank-line"></div>');
                        result.push('');
                    }
                    blankLineCount = 0;
                }
                // Entering code block - push the opening fence and continue
                inCodeBlock = true;
                codeBlockFence = fenceMatch[1];
                result.push(line);
                continue;  // Skip rest of processing for this line
            } else if (line.startsWith(codeBlockFence) && line.slice(codeBlockFence.length).trim() === '') {
                // Exiting code block - push the closing fence and continue
                inCodeBlock = false;
                codeBlockFence = '';
                result.push(line);
                continue;  // Skip rest of processing for this line
            }
        }
        
        if (inCodeBlock) {
            // Inside code block, preserve line as-is
            result.push(line);
        } else if (line.trim() === '') {
            // Blank line outside code block
            blankLineCount++;
        } else {
            // Non-blank line outside code block (and not a fence)
            if (blankLineCount > 0) {
                // First blank line = standard paragraph break
                result.push('');
                // The first blank line is normal Markdown separation. Only
                // preserve additional blank lines as visible spacing.
                for (let i = 1; i < blankLineCount; i++) {
                    result.push('<div class="blank-line"></div>');
                    result.push('');
                }
            }
            result.push(line);
            blankLineCount = 0;
        }
    }
    
    // Handle trailing blank lines at end of document
    if (blankLineCount > 0) {
        result.push('');
        for (let i = 1; i < blankLineCount; i++) {
            result.push('<div class="blank-line"></div>');
            result.push('');
        }
    }
    
    return result.join('\n');
}

export function renderMarkdown(markdown: string): string {
    const escapeHtml = (value: string) => value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const renderer = new marked.Renderer();
    renderer.code = (code, infostring) => {
        const info = (infostring || '').trim();
        const infoParts = info.split(/\s+/);
        const lang = infoParts[0] || '';
        const meta = infoParts.slice(1).join(' ');
        const widthMatch = meta.match(/\bwidth\s*=\s*([^\s]+)/i);
        const widthValue = widthMatch?.[1];
        if (lang === 'zef') {
            try {
                const data = JSON.parse(code) as { __type?: unknown };
                const entityType = data?.__type;
                if (typeof entityType === 'string' && resolveZefSvelteComponent(entityType)) {
                    const encodedData = Buffer.from(code, 'utf8').toString('base64');
                    return `<div class="zef-entity-render" data-zef-entity-type="${escapeHtml(entityType)}" data-zef-entity-data="${encodedData}"></div>\n`;
                }
            } catch {
                // The Zef CLI parses Zen literals at the asynchronous preview
                // boundary. Other Zef code stays source.
                if (code.trim().startsWith('ET.') || /^Graph\s*\(/.test(code.trim())) {
                    const encodedSource = Buffer.from(code, 'utf8').toString('base64');
                    return `<div class="zef-zen-entity" data-zef-zen-source="${encodedSource}"></div>\n`;
                }
            }
        }
        const widthAttr = widthValue ? ` data-zef-width="${escapeHtml(widthValue)}"` : '';
        const langClass = lang ? ` class="language-${escapeHtml(lang)}"` : '';
        return `<pre${widthAttr}><code${langClass}>${escapeHtml(code)}</code></pre>\n`;
    };

    // Marked passes raw HTML, addresses and, after some raw tags, plain text through unchanged.
    const base = new marked.Renderer();
    renderer.html = html => safeRawHtml(html);
    renderer.text = escapeKeepingEntities;
    renderer.link = (href, title, text) => {
        const url = safeLink(href);
        return url === null ? text : base.link(url, title, text);
    };
    renderer.image = (href, title, text) => {
        const url = safeUrl(href, 'image');
        return url === null ? text : base.image(url, title, text);
    };

    marked.setOptions({
        gfm: true,
        breaks: true,
        renderer
    });

    // Marked mangles LaTex syntax. Protect complete expressions, but leave all
    // Markdown code untouched: delimiter-looking text in code must never pair
    // with a later expression and corrupt the remainder of the document.
    const protectedMath = protectMath(markdown);

    // Preserve extra blank lines before parsing
    const processedMarkdown = preserveBlankLines(protectedMath.markdown);

    let html = marked.parse(processedMarkdown) as string;

    // Reinsert original math expressions for KaTeX auto-render.
    html = restoreProtectedMath(html, protectedMath);
    
    // Remove disabled attribute from checkboxes to make them interactive
    // Marked generates: <input disabled="" type="checkbox"> for unchecked
    // and: <input checked="" disabled="" type="checkbox"> for checked
    html = html.replace(/<input disabled="" type="checkbox">/g, '<input type="checkbox">');
    html = html.replace(/<input checked="" disabled="" type="checkbox">/g, '<input type="checkbox" checked>');

    // Transform Obsidian-style callouts: > [!type] Title
    // marked with breaks:true converts newlines to <br>, so we match <br> or <br/> as separator
    // The blockquote may contain multiple <p> tags for multi-paragraph callouts
    html = html.replace(/<blockquote>\s*<p>\[!([\w-]+)\]([\s\S]*?)<\/blockquote>/g,
        (match, type, rest) => {
            // Split title from body at first <br>
            const brMatch = rest.match(/^(.*?)(?:<br\s*\/?>)([\s\S]*)$/);
            let title: string, body: string;
            if (brMatch) {
                title = brMatch[1];
                // Remove trailing </p> and any extra <p> wrappers from body
                body = brMatch[2].replace(/<\/?p>/g, '').trim();
            } else {
                // No body, just title (remove closing </p>)
                title = rest.replace(/<\/p>/, '').trim();
                body = '';
            }
            const calloutType = type.toLowerCase();
            // Inline SVG icons (stroke-based, 24x24, use currentColor)
            const svgInfo = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>';
            const svgWarn = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
            const svgCheck = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>';
            const svgDanger = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>';
            const svgTip = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 00-4 12.7V17h8v-2.3A7 7 0 0012 2z"/></svg>';
            const svgQuote = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V21z"/><path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3z"/></svg>';
            const svgList = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>';
            const svgPen = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>';

            const calloutConfig: Record<string, { icon: string; colorClass: string }> = {
                tip:      { icon: svgTip, colorClass: 'callout-tip' },
                info:     { icon: svgInfo, colorClass: 'callout-info' },
                note:     { icon: svgInfo, colorClass: 'callout-info' },
                warning:  { icon: svgWarn, colorClass: 'callout-warning' },
                caution:  { icon: svgWarn, colorClass: 'callout-warning' },
                danger:   { icon: svgDanger, colorClass: 'callout-danger' },
                error:    { icon: svgDanger, colorClass: 'callout-danger' },
                success:  { icon: svgCheck, colorClass: 'callout-success' },
                check:    { icon: svgCheck, colorClass: 'callout-success' },
                example:  { icon: svgList, colorClass: 'callout-info' },
                quote:    { icon: svgQuote, colorClass: 'callout-info' },
                abstract: { icon: svgPen, colorClass: 'callout-info' },
            };
            const config = calloutConfig[calloutType] || { icon: 'ℹ️', colorClass: 'callout-info' };
            const titleText = title.trim() || calloutType.charAt(0).toUpperCase() + calloutType.slice(1);
            // Body may contain <br> from marked's breaks:true — convert to proper paragraphs
            const bodyHtml = body.trim() ? `<div class="callout-body">${body.trim()}</div>` : '';
            return `<div class="callout ${config.colorClass}">` +
                `<div class="callout-header"><span class="callout-icon">${config.icon}</span><span class="callout-title">${titleText}</span></div>` +
                bodyHtml +
                `</div>`;
        }
    );

    // Transform Obsidian-style wiki links: [[Page Name]] or [[Page Name|Display Text]]
    // Only in text and simple inline markup: code blocks and the attributes of tags stay as they are.
    const parts = html.split(/(<pre[\s\S]*?<\/pre>|<(?!\/?(?:code|strong|em|del)>)[^>]*>)/gi);
    html = parts.map((part, i) => {
        // Odd indices are <pre> blocks and other tags — leave them alone
        if (i % 2 === 1) { return part; }
        return part.replace(/(?<!!)\[\[([^\]]+)\]\]/g, (_match, target: string) => {
            const pipeIndex = target.indexOf('|');
            const pageName = (pipeIndex >= 0 ? target.substring(0, pipeIndex) : target).replace(/<[^>]*>/g, '').trim();
            const displayName = (pipeIndex >= 0 ? target.substring(pipeIndex + 1) : target).trim();
            return `<a class="wiki-link" data-target="${pageName}">${displayName}</a>`;   // already escaped
        });
    }).join('');

    // Wrap tables in a scrollable, centering container
    html = html.replace(/<table[ >]/g, '<div class="table-wrapper">$&');
    html = html.replace(/<\/table>/g, '</table></div>');

    return html;
}

/**
 * Convert relative image paths in HTML to webview URIs and wrap with copy button
 * This is necessary because webviews can't directly access local file:// URLs
 */
function escapeSvelteEmbedSource(source: string): string {
    return source
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function renderSvelteEmbed(hash: string, source: string | null): string {
    const content = source
        ? `<pre data-lang="svelte" data-zef-svelte-embed-source><code>${escapeSvelteEmbedSource(source)}</code></pre>`
        : '<div class="svelte-error-report">Stored Svelte component was not found.</div>';
    const canCompile = source ? '' : ' disabled';
    const isLongSource = (source?.split('\n').length || 0) > 25;
    const heightButton = isLongSource
        ? '<button class="code-block-expand code-block-expand-height zef-svelte-embed-height" title="Toggle full height">⇕</button>'
        : '';
    const sourceClass = `code-block-content svelte-source-code active${isLongSource ? ' height-collapsed' : ''}`;
    return `<div class="code-block-container svelte-container zef-svelte-embed" data-zef-svelte-embed-hash="${hash}">
        <div class="code-block-tabs">
            <button class="code-block-tab" data-zef-svelte-embed-tab="rendered">Rendered</button>
            <button class="code-block-tab active" data-zef-svelte-embed-tab="source">Source Code</button>
            <div class="svelte-header-actions">
                <button class="code-block-run zef-svelte-embed-compile"${canCompile}>▶ Compile</button>
                <div class="code-block-lang">Svelte <span class="zef-svelte-embed-compile-time"></span></div>
                ${heightButton}
                <button class="code-copy-btn" title="Copy Svelte source" aria-label="Copy Svelte source" data-action="copy-code"><svg viewBox="0 0 24 24"><rect x="8" y="6" width="12" height="15" rx="1.5" ry="1.5"></rect><path d="M4 18V5a1.5 1.5 0 0 1 1.5-1.5h9"></path></svg></button>
            </div>
        </div>
        <div class="code-block-content svelte-rendered zef-svelte-embed-rendered">
            <div class="svelte-placeholder"><div class="placeholder-text">Not yet compiled</div></div>
        </div>
        <div class="${sourceClass}">${content}</div>
    </div>`;
}

/** Resolve stored ET.SvelteComponent embeds to source-backed Svelte preview boxes. */
async function resolveZefSvelteEmbeds(html: string): Promise<string> {
    const embedTagRegex = /<div class="zef-svelte-embed" data-zef-svelte-hash="(🗿-[0-9a-fA-F]{64})"><\/div>/g;
    const hashes = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = embedTagRegex.exec(html)) !== null) {
        hashes.add(match[1]);
    }
    if (hashes.size === 0) { return html; }

    const service = TokoloshService.getInstance();
    const sources = new Map<string, string | null>();
    await Promise.all([...hashes].map(async hash => {
        const source = await service.resolveTextValue('ET.SvelteComponent', hash);
        if (source !== null) {
            svelteEmbedSources.set(hash, source);
        }
        sources.set(hash, source);
    }));

    return html.replace(embedTagRegex, (_tag, hash: string) => renderSvelteEmbed(hash, sources.get(hash) || null));
}

const entityRenderHtmlCache = new Map<string, string>();

function renderZefSource(source: string): string {
    return `<pre><code class="language-zef">${escapeSvelteEmbedSource(source)}</code></pre>\n`;
}

async function renderEntityComponent(entity: Record<string, unknown>): Promise<string> {
    const entityType = entity.__type;
    if (typeof entityType !== 'string') throw new Error('entity data has no string __type');
    if (!extensionPath) throw new Error('the extension path is unavailable');

    const component = loadZefSvelteComponent(extensionPath, entityType);
    if (!component) throw new Error(`no registered Svelte component dispatches on ${entityType}`);

    const cacheKey = contentHash(`${component.source}\u0000${JSON.stringify(entity)}`);
    let renderedHtml = entityRenderHtmlCache.get(cacheKey);
    if (!renderedHtml) {
        const result = await compileSvelteComponent(component.source, extensionPath, { data: entity });
        if (!result.success || !result.html) throw new Error(result.error || 'Svelte compilation failed');
        renderedHtml = result.html;
        entityRenderHtmlCache.set(cacheKey, renderedHtml);
    }

    const encodedHtml = Buffer.from(renderedHtml, 'utf8').toString('base64');
    return `<div class="zef-entity-render" data-zef-entity-type="${escapeHtmlForError(entityType)}" data-zef-entity-html="${encodedHtml}"></div>`;
}

/** Resolve JSON entity fences and Zen literal fences through the component catalogue. */
async function resolveZefEntityRenders(html: string): Promise<string> {
    const jsonTagRegex = /<div class="zef-entity-render" data-zef-entity-type="(ET\.[A-Za-z]\w*(?:\.[A-Za-z]\w*)*)" data-zef-entity-data="([A-Za-z0-9+/=]+)"><\/div>/g;
    const jsonTags = [...html.matchAll(jsonTagRegex)];
    const jsonReplacements = await Promise.all(jsonTags.map(async match => {
        const [tag, fenceType, encodedData] = match;
        try {
            const data = JSON.parse(Buffer.from(encodedData, 'base64').toString('utf8')) as unknown;
            if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('the fence body must be a JSON object');
            const entity = data as Record<string, unknown>;
            if (entity.__type !== fenceType) throw new Error(`data.__type does not match ${fenceType}`);
            return [tag, await renderEntityComponent(entity)] as const;
        } catch (error: any) {
            return [tag, `<div class="svelte-error-report">Entity render error: ${escapeHtmlForError(error?.message ?? String(error))}</div>`] as const;
        }
    }));
    const jsonLookup = new Map(jsonReplacements);
    html = html.replace(jsonTagRegex, tag => jsonLookup.get(tag) ?? tag);

    const zenTagRegex = /<div class="zef-zen-entity" data-zef-zen-source="([A-Za-z0-9+/=]+)"><\/div>/g;
    const zenTags = [...html.matchAll(zenTagRegex)];
    const zenReplacements = await Promise.all(zenTags.map(async match => {
        const [tag, encodedSource] = match;
        const source = Buffer.from(encodedSource, 'base64').toString('utf8');
        try {
            const entity = await parseZenEntityToJson(source);
            if (entity && typeof entity.__type === 'string' && resolveZefSvelteComponent(entity.__type)) {
                return [tag, await renderEntityComponent(entity)] as const;
            }
        } catch {
            // Keep source visible when conversion is unavailable or invalid.
        }
        return [tag, renderZefSource(source)] as const;
    }));
    const zenLookup = new Map(zenReplacements);
    return html.replace(zenTagRegex, tag => zenLookup.get(tag) ?? tag);
}

/**
 * Resolve rendered Zef image embeds to data URIs via the local tokolosh service.
 * Falls back to placeholder SVGs if the tokolosh is unavailable or the hash is not found.
 */
async function resolveZefImageEmbeds(html: string): Promise<string> {
    const embedTagRegex = /<img data-zef-image-type="([A-Za-z]\w*)" data-zef-image-hash="(🗿-[0-9a-fA-F]{64})"(?: data-zef-image-dimensions="(\d+(?:x\d+)?)")? alt="">/g;
    const embeds = new Map<string, { type: string; hash: string }>();
    let match: RegExpExecArray | null;
    while ((match = embedTagRegex.exec(html)) !== null) {
        embeds.set(`${match[1]}/${match[2]}`, { type: match[1], hash: match[2] });
    }
    debugLog(`resolveZefImageEmbeds: found ${embeds.size} unique embeds`);
    if (embeds.size === 0) { return html; }

    const service = TokoloshService.getInstance();
    const sources = new Map<string, string>();
    await Promise.all([...embeds.entries()].map(async ([key, image]) => {
        try {
            const dataUri = await service.resolveImage(image.type, image.hash);
            sources.set(key, dataUri || buildPlaceholderDataUri(image.type, image.hash, 'Not found'));
        } catch (error) {
            debugLog(`resolveZefImageEmbeds: ${key} failed: ${String(error)}`);
            sources.set(key, buildPlaceholderDataUri(image.type, image.hash, 'Unavailable'));
        }
    }));

    return html.replace(embedTagRegex, (_tag, type: string, hash: string, dimensions: string | undefined) => {
        const src = sources.get(`${type}/${hash}`) || buildPlaceholderDataUri(type, hash, 'Unavailable');
        return `<img src="${src}" alt=""${imageDimensionAttributes(dimensions)}>`;
    });
}

function htmlDataAttribute(tag: string, name: string): string | undefined {
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escapedName}="([^"]*)"`, 'i').exec(tag)?.[1];
}

function imageDimensionAttributes(encodedDimensions: string | undefined): string {
    return zefImageDimensionAttributes(decodeObsidianImageData(encodedDimensions) || undefined);
}

function isExistingFile(filePath: string): boolean {
    try {
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

function convertImagePaths(html: string, docDir: string, webview: vscode.Webview): string {
    // Match img tags with src attribute, but not "src=" inside the text of another attribute.
    const imgRegex = /<img\s+((?:[\w-]+(?:="[^"]*")?\s+)*?)src="([^"]+)"([^>]*)>/g;
    
    // Copy button SVG icon - two overlapping document pages, taller aspect ratio
    const copyButtonSvg = `<svg viewBox="0 0 24 24"><rect x="8" y="6" width="12" height="15" rx="1.5" ry="1.5"></rect><path d="M4 18V5a1.5 1.5 0 0 1 1.5-1.5h9"></path></svg>`;
    
    return html.replace(imgRegex, (match, before, src, after) => {
        const isObsidianImage = before.startsWith('data-obsidian-image-embed');
        const obsidianSource = isObsidianImage
            ? decodeObsidianImageData(htmlDataAttribute(match, 'data-obsidian-source'))
            : null;
        const obsidianRaw = isObsidianImage
            ? decodeObsidianImageData(htmlDataAttribute(match, 'data-obsidian-raw'))
            : null;

        // An Obsidian embed is only rendered as an image when its local file is present.
        // Otherwise retain the author's link syntax and show a quiet missing-file hint.
        if (isObsidianImage) {
            const absolutePath = obsidianSource ? resolveObsidianImagePath(docDir, obsidianSource) : null;
            if (!absolutePath || !isExistingFile(absolutePath)) {
                return renderMissingObsidianImageEmbed(obsidianRaw || `![[${obsidianSource || src}]]`);
            }
            const imgSrc = webview.asWebviewUri(vscode.Uri.file(absolutePath)).toString();
            const dimensions = imageDimensionAttributes(htmlDataAttribute(match, 'data-obsidian-dimensions'));
            return `<span class="image-container">
                <img ${before}src="${imgSrc}"${after}${dimensions}>
                <button class="image-copy-btn" data-action="copy-image" title="Copy image to clipboard">
                    ${copyButtonSvg}
                </button>
            </span>`;
        }

        let imgSrc = src;
        
        // Convert relative paths to webview URIs; remote, data, and VS Code URIs stay untouched.
        if (!src.startsWith('http://') && !src.startsWith('https://') && 
            !src.startsWith('data:') && !src.startsWith('vscode-')) {
            // Convert relative paths to webview URIs.
            const file = src.replace(/&#39;/g, "'").replace(/&amp;/g, '&');
            const absolutePath = path.isAbsolute(file) ? file : path.join(docDir, file);
            imgSrc = webview.asWebviewUri(vscode.Uri.file(absolutePath)).toString();
        }
        
        // Wrap image in container with copy button
        return `<span class="image-container">
            <img ${before}src="${imgSrc}"${after}>
            <button class="image-copy-btn" data-action="copy-image" title="Copy image to clipboard">
                ${copyButtonSvg}
            </button>
        </span>`;
    });
}

function getWebviewContent(renderedHtml: string, existingOutputs: { [blockId: number]: string } = {}, existingSideEffects: { [blockId: number]: string } = {}, mermaidUri: string = '', existingRenderedHtml: { [blockId: number]: string } = {}, documentSettings: ZefSettings = {}, katexCssUri: string = '', katexJsUri: string = '', katexAutoRenderUri: string = '', katexFontsUri: string = '', excalidrawEditorJsUri: string = '', excalidrawEditorCssUri: string = '', excalidrawEditorBaseUri: string = '', blockSourceLines: number[] = [], existingFigures: { [blockId: number]: string[] } = {}, existingFigureData: { [blockId: number]: string[] } = {}): string {
    // Get the view width setting
    const widthPercent = vscode.workspace.getConfiguration('zef').get('viewWidthPercent', 100) as number;
    const maxWidth = Math.round(680 * widthPercent / 100);
    
    // Serialize existing outputs, side effects, and rendered HTML as JSON for the webview
    // Without any "<", the data cannot end the script element or open a comment in it
    const escapeForScript = (json: string) => json.replace(/</g, '\\u003c');
    const documentHtmlJson = escapeForScript(JSON.stringify(renderedHtml));
    const outputsJson = escapeForScript(JSON.stringify(existingOutputs));
    const sideEffectsJson = escapeForScript(JSON.stringify(existingSideEffects));
    const renderedHtmlJson = escapeForScript(JSON.stringify(existingRenderedHtml));
    const documentSettingsJson = escapeForScript(JSON.stringify(documentSettings));
    const blockSourceLinesJson = escapeForScript(JSON.stringify(blockSourceLines));
    const figuresJson = escapeForScript(JSON.stringify(existingFigures));
    const figureDataJson = escapeForScript(JSON.stringify(existingFigureData));

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Zef Preview</title>
    ${katexCssUri ? `
    <!-- KaTeX CSS for LaTeX math rendering -->
    <link rel="stylesheet" href="${katexCssUri}">
    <style>
        /* Override KaTeX font paths to use webview URIs */
        @font-face { font-family: KaTeX_AMS; src: url('${katexFontsUri}/KaTeX_AMS-Regular.woff2') format('woff2'); font-weight: normal; font-style: normal; }
        @font-face { font-family: KaTeX_Caligraphic; src: url('${katexFontsUri}/KaTeX_Caligraphic-Bold.woff2') format('woff2'); font-weight: bold; font-style: normal; }
        @font-face { font-family: KaTeX_Caligraphic; src: url('${katexFontsUri}/KaTeX_Caligraphic-Regular.woff2') format('woff2'); font-weight: normal; font-style: normal; }
        @font-face { font-family: KaTeX_Fraktur; src: url('${katexFontsUri}/KaTeX_Fraktur-Bold.woff2') format('woff2'); font-weight: bold; font-style: normal; }
        @font-face { font-family: KaTeX_Fraktur; src: url('${katexFontsUri}/KaTeX_Fraktur-Regular.woff2') format('woff2'); font-weight: normal; font-style: normal; }
        @font-face { font-family: KaTeX_Main; src: url('${katexFontsUri}/KaTeX_Main-Bold.woff2') format('woff2'); font-weight: bold; font-style: normal; }
        @font-face { font-family: KaTeX_Main; src: url('${katexFontsUri}/KaTeX_Main-Italic.woff2') format('woff2'); font-weight: normal; font-style: italic; }
        @font-face { font-family: KaTeX_Main; src: url('${katexFontsUri}/KaTeX_Main-Regular.woff2') format('woff2'); font-weight: normal; font-style: normal; }
        @font-face { font-family: KaTeX_Math; src: url('${katexFontsUri}/KaTeX_Math-BoldItalic.woff2') format('woff2'); font-weight: bold; font-style: italic; }
        @font-face { font-family: KaTeX_Math; src: url('${katexFontsUri}/KaTeX_Math-Italic.woff2') format('woff2'); font-weight: normal; font-style: italic; }
        @font-face { font-family: KaTeX_SansSerif; src: url('${katexFontsUri}/KaTeX_SansSerif-Bold.woff2') format('woff2'); font-weight: bold; font-style: normal; }
        @font-face { font-family: KaTeX_SansSerif; src: url('${katexFontsUri}/KaTeX_SansSerif-Italic.woff2') format('woff2'); font-weight: normal; font-style: italic; }
        @font-face { font-family: KaTeX_SansSerif; src: url('${katexFontsUri}/KaTeX_SansSerif-Regular.woff2') format('woff2'); font-weight: normal; font-style: normal; }
        @font-face { font-family: KaTeX_Script; src: url('${katexFontsUri}/KaTeX_Script-Regular.woff2') format('woff2'); font-weight: normal; font-style: normal; }
        @font-face { font-family: KaTeX_Size1; src: url('${katexFontsUri}/KaTeX_Size1-Regular.woff2') format('woff2'); font-weight: normal; font-style: normal; }
        @font-face { font-family: KaTeX_Size2; src: url('${katexFontsUri}/KaTeX_Size2-Regular.woff2') format('woff2'); font-weight: normal; font-style: normal; }
        @font-face { font-family: KaTeX_Size3; src: url('${katexFontsUri}/KaTeX_Size3-Regular.woff2') format('woff2'); font-weight: normal; font-style: normal; }
        @font-face { font-family: KaTeX_Size4; src: url('${katexFontsUri}/KaTeX_Size4-Regular.woff2') format('woff2'); font-weight: normal; font-style: normal; }
        @font-face { font-family: KaTeX_Typewriter; src: url('${katexFontsUri}/KaTeX_Typewriter-Regular.woff2') format('woff2'); font-weight: normal; font-style: normal; }
    </style>
    ` : ''}
    <style>
        /* Elegant dark theme inspired by AKB landing page */
        :root {
            --bg-color: #0a0a0a;
            --text-color: #fafafa;
            --text-muted: #bbb;
            --text-dim: #999;
            --code-bg: #141414;
            --border-color: #222;
            --heading-color: #fafafa;
            --link-color: #888;
            --accent: #444;
            --code-surface: #0d0d0d;
            --code-header: #111111;
            --code-border: #252525;
            --code-header-height: 34px;
            --code-inline-padding: 18px;
        }

        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }

        html {
            overflow-x: hidden;
        }

        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            line-height: 1.8;
            font-size: 0.9rem;
            color: var(--text-color);
            background-color: var(--bg-color);
            padding: 3rem 2rem;
            max-width: ${maxWidth}px;
            margin: 0 auto;
            letter-spacing: 0.02em;
        }

        h1, h2, h3, h4, h5, h6 {
            color: var(--heading-color);
            font-weight: 300;
            letter-spacing: 0.05em;
            margin-top: 2.5rem;
            margin-bottom: 1rem;
        }

        h1 {
            font-size: 2rem;
            padding-bottom: 1rem;
            border-bottom: 1px solid var(--border-color);
        }

        h2 {
            font-size: 1.5rem;
            color: var(--text-muted);
        }

        h3 {
            font-size: 1.2rem;
            color: var(--text-muted);
        }

        p {
            margin: 0.85em 0;
            color: var(--text-dim);
        }

        /* Preserve extra blank lines (Obsidian-style) */
        .blank-line {
            height: 1.5em;
        }

        a {
            color: var(--link-color);
            text-decoration: none;
            border-bottom: 1px solid var(--border-color);
            transition: color 0.2s, border-color 0.2s;
        }

        a:hover {
            color: var(--text-color);
            border-color: var(--text-muted);
        }

        a.wiki-link {
            color: #7ec8e3;
            border-bottom: 0.5px solid #7ec8e366;
            cursor: pointer;
        }

        a.wiki-link:hover {
            color: #a8ddf0;
            border-bottom-color: #a8ddf0;
        }

        .document-identity {
            display: flex;
            align-items: center;
            gap: 0.65rem;
            margin: 0 0 1.5rem;
            color: var(--text-muted);
        }

        .document-identity-type {
            display: inline-flex;
            align-items: center;
            gap: 0.4rem;
            max-width: 100%;
            padding: 0.22rem 0.4rem 0.22rem 0.7rem;
            border: 1px solid #2b2b2b;
            border-radius: 999px;
            color: #d0d0d0;
            background: #0b0b0b;
            box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.025);
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            font-size: 0.76rem;
            line-height: 1.4;
            white-space: nowrap;
        }

        .document-identity-text {
            overflow: hidden;
            text-overflow: ellipsis;
        }

        .document-identity-copy {
            display: inline-flex;
            flex: 0 0 auto;
            align-items: center;
            justify-content: center;
            width: 1.25rem;
            height: 1.25rem;
            padding: 0;
            border: 0;
            border-radius: 50%;
            color: currentColor;
            background: transparent;
            cursor: pointer;
            opacity: 0.3;
            transition: opacity 0.15s ease, background 0.15s ease;
        }

        .document-identity-copy:hover,
        .document-identity-copy:focus-visible {
            background: rgba(255, 255, 255, 0.06);
            opacity: 0.8;
            outline: none;
        }

        .document-identity-copy.copied {
            opacity: 1;
        }

        .document-identity-copy svg {
            width: 0.75rem;
            height: 0.75rem;
        }

        .frontmatter-properties {
            margin: 0 0 2rem;
        }

        .frontmatter-property {
            display: grid;
            grid-template-columns: 1.25rem minmax(6rem, 8rem) minmax(0, 1fr);
            align-items: start;
            min-height: 1.9rem;
            color: var(--text-dim);
        }

        .frontmatter-property-icon {
            color: #666;
            font-size: 0.8rem;
        }

        .frontmatter-property-name {
            overflow: hidden;
            padding-right: 0.75rem;
            color: #858585;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .frontmatter-property-value {
            min-width: 0;
            overflow-wrap: anywhere;
            color: #ccc;
        }

        .frontmatter-chips {
            display: flex;
            flex-wrap: wrap;
            gap: 0.28rem;
        }

        .frontmatter-chip {
            padding: 0 0.45rem;
            border: 1px solid #3b518d;
            border-radius: 999px;
            color: #91b2ff;
            background: #141a2d;
            font-size: 0.74rem;
            line-height: 1.45;
        }

        .frontmatter-rating {
            display: inline-flex;
            gap: 0.12rem;
            font-size: 0.9rem;
            line-height: 1.55;
            letter-spacing: 0.02rem;
        }

        .frontmatter-star.filled {
            color: #f0b84b;
        }

        .frontmatter-star.empty {
            color: #51462f;
        }

        .frontmatter-time-group {
            display: inline-flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 0.4rem;
        }

        .frontmatter-time {
            display: inline-flex;
            align-items: center;
            gap: 0.3rem;
            padding: 0 0.45rem;
            border: 1px solid #3b518d;
            border-radius: 5px;
            color: #91b2ff;
            background: #141a2d;
            font-size: 0.74rem;
            font-variant-numeric: tabular-nums;
            line-height: 1.45;
        }

        .frontmatter-time-icon {
            color: #83a9ff;
            font-size: 0.72rem;
        }

        .frontmatter-time-zone {
            color: #687fae;
            font-size: 0.66rem;
        }

        .frontmatter-relative-time {
            color: #777;
            font-size: 0.72rem;
            white-space: nowrap;
        }

        .frontmatter-empty {
            color: #555;
        }

        .frontmatter-error {
            margin: 0 0 1.5rem;
            padding: 0.65rem 0.8rem;
            border: 1px solid #4b302b;
            border-radius: 6px;
            color: #d99a8f;
            background: #1b1211;
            font-size: 0.8rem;
        }

        code {
            font-family: 'SF Mono', 'Fira Code', Consolas, 'Courier New', monospace;
            background-color: var(--code-bg);
            padding: 0.2em 0.5em;
            border-radius: 6px;
            font-size: 0.84em;
            color: #e0e0e0;
            border: 1px solid #2a2a2a;
        }

        pre code {
            border: none;
            padding: 0;
            border-radius: 0;
            background: none;
        }

        pre {
            background-color: var(--code-surface);
            border: 1px solid var(--code-border);
            border-radius: 6px;
            padding: 1rem var(--code-inline-padding);
            overflow-x: auto;
            position: relative;
            margin: 0.85rem 0;
        }

        pre code {
            background-color: transparent;
            padding: 0;
            font-size: 0.8rem;
            line-height: 1.55;
            color: #d4d4d4;
        }

        /* Syntax highlighting - subtle and elegant */
        .hl-kw { color: #69bdce !important; }
        .hl-str { color: #a784f9 !important; }
        .hl-cmt { color: #8995ad !important; font-style: normal; }
        .hl-fn { color: #b4e150 !important; }
        .hl-num { color: #e1c540 !important; }
        .hl-ty { color: #7dbbad !important; }
        .hl-lit { color: #689ad2 !important; }

        /* Shared JavaScript / TypeScript / Svelte script palette. */
        .web-keyword { color: #69bdce; }
        .web-function,
        .web-decorator { color: #b4e150; }
        .web-type { color: #7dbbad; }
        .web-string { color: #a784f9; }
        .web-number { color: #e1c540; }
        .web-operator { color: #69bdce; }
        .web-literal { color: #689ad2; }
        .web-comment { color: #8995ad; }
        .web-bracket-0 { color: #e1c540; }
        .web-bracket-1 { color: #da70d6; }
        .web-bracket-2 { color: #179fff; }
        .web-bracket-3 { color: #e06c75; }

        /* HTML and Svelte markup use the same saturated semantic palette. */
        .markup-angle { color: #7e7e7e; }
        .markup-tag { color: #99e490; }
        .markup-attribute { color: #aad9fa; }
        .markup-string { color: #a784f9; }
        .markup-comment { color: #8995ad; }
        .markup-doctype { color: #7dbbad; }

        /* JSON uses the green-key, purple-value palette and bracket-pair
           colors from the reference editor theme. */
        .json-key { color: #99e490; }
        .json-string { color: #a784f9; }
        .json-number { color: #e4c65a; }
        .json-literal { color: #689ad2; }
        .json-punctuation { color: #b8b8b8; }
        .json-bracket-0 { color: #ffd700; }
        .json-bracket-1 { color: #da70d6; }
        .json-bracket-2 { color: #179fff; }

        /* Python palette matching the cyan/lime/yellow reference theme. */
        .python-keyword { color: #69bdce; }
        .python-function,
        .python-builtin,
        .python-decorator { color: #b4e150; }
        .python-type { color: #7dbbad; }
        .python-string { color: #a784f9; }
        .python-number,
        .python-bracket { color: #e1c540; }
        .python-literal { color: #689ad2; }
        .python-comment { color: #69717a; }

        /* Rust palette matching the reference's lime calls, cyan keywords,
           teal types, and bracket-pair colors. */
        .rust-declaration-keyword { color: #e06c75; }
        .rust-keyword { color: #69bdce; }
        .rust-function { color: #b4e150; }
        .rust-type { color: #7dbbad; }
        .rust-string { color: #a784f9; }
        .rust-number,
        .rust-operator { color: #e1c540; }
        .rust-literal { color: #689ad2; }
        .rust-comment { color: #8995ad; }
        .rust-bracket-0 { color: #e1c540; }
        .rust-bracket-1 { color: #da70d6; }
        .rust-bracket-2 { color: #179fff; }
        .rust-bracket-3 { color: #e06c75; }
        
        /* Mermaid diagrams */
        .mermaid {
            background: transparent;
            text-align: center;
            padding: 1.5rem 0;
            margin: 1.5rem 0;
        }
        .mermaid svg {
            max-width: 100%;
            height: auto;
        }

        /* Full-width breakout for diagrams and wide entity components */
        .code-block-container.full-width {
            width: 100vw;
            max-width: 100vw;
            margin-left: calc(-50vw + 50%);
            border-radius: 0;
            border-left: none;
            border-right: none;
        }
        .zef-entity-render {
            position: relative;
            left: 50%;
            width: 100%;
            max-width: 100%;
            transform: translateX(-50%);
            transition: width 250ms cubic-bezier(0.4, 0, 0.2, 1), max-width 250ms cubic-bezier(0.4, 0, 0.2, 1);
            will-change: width, max-width;
        }
        .zef-entity-render.full-width {
            width: 100vw;
            max-width: 100vw;
            border-radius: 0;
            border-left: none;
            border-right: none;
        }
        .zef-entity-render iframe.svelte-preview-frame {
            transition: height 250ms cubic-bezier(0.4, 0, 0.2, 1);
        }
        @media (prefers-reduced-motion: reduce) {
            .zef-entity-render,
            .zef-entity-render iframe.svelte-preview-frame { transition: none; }
        }


        /* Excalidraw diagrams */
        .excalidraw-container {
            margin: 1.5rem 0;
            border: 1px solid var(--border-color);
            border-radius: 8px;
            overflow: hidden;
        }

        .excalidraw-rendered {
            padding: 1rem;
            background: #0b0b0b;
            display: flex;
            justify-content: center;
            align-items: center;
        }

        .excalidraw-rendered svg {
            max-width: 100%;
            height: auto;
        }

        .excalidraw-wide {
            width: min(100vw - 4rem, 1100px);
            margin-left: calc(50% - 50vw);
        }

        .excalidraw-full {
            width: calc(100vw - 4rem);
            margin-left: calc(50% - 50vw);
        }

        .excalidraw-inline-editor {
            width: 100%;
            height: 600px;
            position: relative;
            background: #121212;
        }

        /* KaTeX math equations */
        .katex-display {
            margin: 1.5em 0;
            overflow-x: auto;
            overflow-y: hidden;
            text-align: center;
            padding: 0 5px;
        }
        
        .katex {
            font-size: 1.1em;
            color: var(--text-color);
        }
        
        .katex-display .katex {
            font-size: 1.21em;
        }
        
        .katex-display > .katex {
            overflow-x: unset;
            padding: 0.5em 0;
        }
        
        /* Scrollbar for long equations */
        .katex-display::-webkit-scrollbar {
            height: 4px;
            background: transparent;
        }
        
        .katex-display::-webkit-scrollbar-thumb {
            background-color: var(--border-color);
            border-radius: 2px;
        }

        /* Svelte preview */
        .zef-svelte-embed {
            outline: 1px solid rgba(100, 116, 139, 0.42);
            outline-offset: 4px;
        }

        .svelte-container .code-block-lang {
            margin-left: 0;
        }

        .svelte-header-actions {
            display: flex;
            align-items: center;
            gap: 2px;
            margin-left: auto;
            padding-right: 6px;
        }

        .svelte-header-actions .code-block-run {
            margin: 0;
        }

        .svelte-preview-frame {
            width: 100%;
            height: 700px;
            border: none;
            background: var(--code-surface);
        }

        /* HTML preview */
        .html-preview-frame {
            width: 100%;
            height: 700px;
            border: none;
            background: #fff;
        }

        /* Draggable resize handle for preview iframes */
        .preview-resize-handle {
            height: 6px;
            cursor: ns-resize;
            background: var(--border-color);
            position: relative;
            user-select: none;
            -webkit-user-select: none;
        }
        .preview-resize-handle:hover,
        .preview-resize-handle.dragging {
            background: #007acc;
        }
        .preview-resize-handle::after {
            content: '';
            position: absolute;
            left: 50%;
            top: 50%;
            transform: translate(-50%, -50%);
            width: 30px;
            height: 2px;
            background: rgba(255, 255, 255, 0.3);
            border-radius: 1px;
        }
        .preview-resize-handle:hover::after,
        .preview-resize-handle.dragging::after {
            background: rgba(255, 255, 255, 0.6);
        }

        /* Width-resizable container */
        .width-resizable {
            position: relative;
        }
        .preview-resize-handle-right,
        .preview-resize-handle-left {
            position: absolute;
            top: 0;
            width: 8px;
            height: 100%;
            cursor: ew-resize;
            user-select: none;
            -webkit-user-select: none;
            z-index: 10;
        }
        .preview-resize-handle-right { right: -4px; }
        .preview-resize-handle-left { left: -4px; }
        .preview-resize-handle-right:hover,
        .preview-resize-handle-right.dragging,
        .preview-resize-handle-left:hover,
        .preview-resize-handle-left.dragging {
            background: #007acc;
        }
        .preview-resize-handle-right::after,
        .preview-resize-handle-left::after {
            content: '';
            position: absolute;
            left: 50%;
            top: 50%;
            transform: translate(-50%, -50%);
            width: 2px;
            height: 30px;
            background: rgba(255, 255, 255, 0.3);
            border-radius: 1px;
        }
        .preview-resize-handle-right:hover::after,
        .preview-resize-handle-right.dragging::after,
        .preview-resize-handle-left:hover::after,
        .preview-resize-handle-left.dragging::after {
            background: rgba(255, 255, 255, 0.6);
        }
        
        .svelte-placeholder {
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            min-height: 150px;
            text-align: center;
            padding: 24px;
        }
        .svelte-placeholder .placeholder-text {
            font-size: 1.25rem;
            color: var(--text-dim);
            opacity: 0.4;
            font-weight: 400;
        }
        .compile-time {
            font-size: 0.65rem;
            margin-left: 4px;
            font-weight: normal;
        }

        /* Compact code block shell */
        .code-block-container {
            margin: 0.7rem 0 1rem;
            border: 1px solid var(--code-border);
            border-radius: 7px;
            background: var(--code-surface);
            overflow: hidden;
        }

        p:has(+ .code-block-container) {
            margin-bottom: 0.55rem;
        }

        p + .code-block-container {
            margin-top: 0.55rem;
        }

        .code-block-container + p {
            margin-top: 0.85rem;
        }

        .code-block-tabs {
            display: flex;
            align-items: center;
            min-height: var(--code-header-height);
            background: var(--code-header);
            border-bottom: 1px solid #202020;
        }

        .code-block-tab {
            padding: 7px 12px;
            font-size: 0.72rem;
            letter-spacing: 0.025em;
            color: var(--text-dim);
            background: transparent;
            border: none;
            cursor: pointer;
            transition: color 0.2s, background 0.2s;
            text-transform: uppercase;
        }

        .code-block-tab:hover {
            color: var(--text-muted);
            background: rgba(255, 255, 255, 0.05);
        }

        .code-block-tab.active {
            color: var(--text-color);
            background: var(--code-bg);
        }

        .zef-context-menu {
            position: fixed;
            z-index: 10000;
            background: #1e1e1e;
            border: 1px solid #444;
            border-radius: 4px;
            padding: 4px 0;
            min-width: 140px;
            box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
        }

        .zef-context-menu-item {
            display: block;
            width: 100%;
            padding: 6px 16px;
            font-size: 0.8rem;
            color: #ccc;
            background: none;
            border: none;
            cursor: pointer;
            text-align: left;
        }

        .zef-context-menu-item:hover {
            background: #094771;
            color: #fff;
        }

        .code-block-lang {
            margin-left: auto;
            padding: 7px 12px;
            font-size: 0.72rem;
            letter-spacing: 0.025em;
            color: var(--text-dim);
            display: flex;
            align-items: center;
        }

        .code-block-header {
            padding: 0 7px;
        }

        .code-block-header .code-block-lang {
            margin-left: 0;
            padding: 0 8px;
            color: #aaa;
            letter-spacing: 0;
            text-transform: none;
        }

        .code-block-actions {
            display: flex;
            align-items: center;
            gap: 2px;
            margin-left: auto;
        }
        
        /* For mermaid blocks, the first action button has margin-left:auto to push right */
        .mermaid-container .code-block-lang {
            margin-left: 0;
        }

        .zef-slides-rendered {
            min-height: 396px;
            padding: 0;
            background: #06080e;
        }

        .zef-slides-frame {
            display: block;
            width: 100%;
            min-height: 462px;
            border: 0;
            background: #06080e;
        }

        .zef-slides-container.full-width .zef-slides-frame {
            height: auto;
            min-height: 0;
            aspect-ratio: 16 / 9;
        }

        /* Mermaid action buttons */
        .mermaid-export-btn {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 4px 8px;
            margin-right: 6px;
            font-size: 11px;
            color: rgba(255, 255, 255, 0.5);
            background: transparent;
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-radius: 4px;
            cursor: pointer;
            transition: all 0.2s ease;
        }

        .mermaid-export-btn:hover {
            color: rgba(255, 255, 255, 0.9);
            background: rgba(255, 255, 255, 0.05);
            border-color: rgba(255, 255, 255, 0.2);
        }

        .mermaid-export-btn.active {
            color: #61afef;
            background: rgba(97, 175, 239, 0.1);
            border-color: rgba(97, 175, 239, 0.3);
        }

        .mermaid-export-btn svg {
            width: 16px;
            height: 16px;
            stroke: currentColor;
            fill: none;
            stroke-width: 2;
        }

        /* Code block expand toggle */
        .code-block-expand {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 26px;
            height: 26px;
            padding: 0;
            margin: 0;
            font-size: 14px;
            line-height: 1;
            color: #666;
            background: transparent;
            border: 1px solid transparent;
            border-radius: 5px;
            cursor: pointer;
            transition: color 0.15s ease, background 0.15s ease, border-color 0.15s ease;
        }
        .code-block-expand:hover {
            color: #aaa;
            background: rgba(255, 255, 255, 0.035);
            border-color: #292929;
        }
        .code-block-expand.active {
            color: #79a8d8;
            background: rgba(97, 175, 239, 0.06);
            border-color: rgba(97, 175, 239, 0.18);
        }

        .code-block-expand-height {
            font-size: 18px;
        }

        /* Code block height toggle */
        .code-block-content.height-collapsed pre {
            max-height: calc(25 * 1.5em + 16px);
            overflow-y: auto;
        }

        .code-block-container.expanded {
            width: fit-content;
            min-width: 100%;
            max-width: calc(100vw - 4rem);
            margin-left: auto;
            margin-right: auto;
            position: relative;
            left: 50%;
            transform: translateX(-50%);
        }

        .html-container .code-block-lang {
            margin-left: auto;
        }
        
        .code-block-run {
            margin-left: auto;
            padding: 3px 7px;
            min-height: 24px;
            font-size: 0.68rem;
            letter-spacing: 0;
            color: #777;
            background: transparent;
            border: 1px solid transparent;
            border-radius: 5px;
            cursor: pointer;
            transition: color 0.15s ease, background 0.15s ease, border-color 0.15s ease;
            display: flex;
            align-items: center;
            gap: 4px;
        }

        .code-block-actions .code-block-run {
            margin: 0;
        }

        .code-block-run svg {
            width: 10px;
            height: 10px;
        }
        
        .code-block-run:hover {
            color: #aaa;
            background: rgba(255, 255, 255, 0.035);
            border-color: #292929;
        }
        
        .code-block-run.running {
            color: #999;
            background: rgba(255, 255, 255, 0.025);
            border-color: #292929;
            cursor: wait;
        }

        .code-block-run.running svg {
            display: none;
        }
        
        .code-block-run.running::before {
            content: '';
            width: 10px;
            height: 10px;
            border: 2px solid transparent;
            border-top-color: #d19a66;
            border-radius: 50%;
            animation: spin 0.8s linear infinite;
        }
        
        @keyframes spin {
            to { transform: rotate(360deg); }
        }

        .code-block-content {
            display: none;
            position: relative;
        }

        .code-block-content.active {
            display: block;
        }

        .code-block-content pre {
            margin: 0;
            padding: 14px var(--code-inline-padding) 8px;
            border: none;
            border-radius: 0;
            background: var(--code-surface);
        }

        .code-copy-btn {
            position: static;
            width: 26px;
            height: 26px;
            background: transparent;
            border: none;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            opacity: 0.48;
            transition: opacity 0.15s ease, background 0.15s ease;
            padding: 4px;
            z-index: 2;
        }

        .code-block-container:hover .code-copy-btn {
            opacity: 0.7;
        }

        .code-copy-btn:hover {
            opacity: 1 !important;
        }

        .code-copy-btn svg {
            width: 15px;
            height: 15px;
            fill: none;
            stroke: #888;
            stroke-width: 2;
            stroke-linecap: round;
            stroke-linejoin: round;
            filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.5));
        }

        .code-copy-btn:hover svg {
            stroke: #ccc;
        }

        .code-copy-btn.copied {
            background: rgba(60, 120, 80, 0.85);
            border-radius: 6px;
        }

        .code-copy-btn.copied svg {
            stroke: #fff;
        }

        .tab-content-output,
        .tab-content-side-effects {
            padding: 1.5rem;
            background: var(--code-bg);
            color: var(--text-muted);
            font-family: 'SF Mono', 'Fira Code', Consolas, 'Courier New', monospace;
            font-size: 0.8rem;
            line-height: 1.6;
        }

        .tab-content-output .output-label,
        .tab-content-side-effects .effects-label {
            font-size: 0.65rem;
            text-transform: uppercase;
            letter-spacing: 0.1em;
            color: var(--text-dim);
            margin-bottom: 0.5rem;
        }

        .tab-content-output .output-value {
            color: #98c379;
        }

        .tab-content-side-effects .effect-item {
            padding: 4px 0;
            color: #d19a66;
        }

        /* Inline output area below code blocks (Vercel-inspired) */
        .code-block-output-area {
            display: none;
            border-top: 1px solid rgba(255,255,255,0.06);
            background: #000;
            padding: 16px 20px;
            font-family: 'SF Mono', 'Fira Code', Consolas, 'Courier New', monospace;
            font-size: 0.8rem;
            line-height: 1.6;
            color: var(--text-muted);
            position: relative;
        }
        .code-block-output-area.has-content {
            display: block;
        }
        .code-block-output-area .output-value {
            color: #98c379;
        }
        .code-block-output-area .output-value pre {
            margin: 0;
            background: transparent;
        }
        .code-block-output-area .side-effects-separator {
            margin-top: 12px;
            padding-top: 10px;
            border-top: 1px solid rgba(255,255,255,0.04);
        }
        .code-block-output-area .effects-label {
            font-size: 0.65rem;
            text-transform: uppercase;
            letter-spacing: 0.1em;
            color: var(--text-dim);
            margin-bottom: 0.5rem;
            cursor: pointer;
            display: flex;
            align-items: center;
            gap: 4px;
            user-select: none;
        }
        .effects-label:hover {
            color: var(--text-muted);
        }
        .effects-toggle {
            display: inline-block;
            font-size: 0.72rem;
            transition: transform 0.2s ease;
            position: relative;
            top: -1px;
        }
        .side-effects-section.collapsed .effects-toggle {
            transform: rotate(-90deg);
        }
        .side-effects-body {
            overflow: hidden;
            transition: max-height 0.35s ease, opacity 0.25s ease;
            opacity: 1;
        }
        .side-effects-section.collapsed .side-effects-body {
            max-height: 0 !important;
            opacity: 0;
        }
        .side-effects-collapsed-indicator {
            color: var(--text-dim);
            font-size: 1.05rem;
            letter-spacing: 0.15em;
            text-align: center;
            padding: 0;
            line-height: 1;
            opacity: 0;
            max-height: 0;
            overflow: hidden;
            transition: opacity 0.25s ease, max-height 0.25s ease;
        }
        .side-effects-section.collapsed .side-effects-collapsed-indicator {
            opacity: 0.5;
            max-height: 30px;
        }
        .code-block-output-area:hover .code-copy-btn {
            opacity: 0.75;
        }
        .figure-wrapper {
            position: relative;
            margin-top: 12px;
            display: inline-block;
        }
        .figure-wrapper .figure-copy-btn {
            position: absolute;
            top: 8px;
            right: 8px;
            width: 28px;
            height: 28px;
            background: rgba(0,0,0,0.6);
            border: 1px solid rgba(255,255,255,0.15);
            border-radius: 6px;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            opacity: 0;
            transition: opacity 0.2s;
            padding: 4px;
            z-index: 2;
        }
        .figure-wrapper:hover .figure-copy-btn {
            opacity: 0.75;
        }
        .figure-wrapper .figure-copy-btn:hover {
            opacity: 1;
            background: rgba(0,0,0,0.8);
            border-color: rgba(255,255,255,0.3);
        }
        .figure-wrapper .figure-copy-btn svg {
            width: 16px;
            height: 16px;
            fill: none;
            stroke: #ccc;
            stroke-width: 2;
            stroke-linecap: round;
            stroke-linejoin: round;
        }
        .figure-wrapper .figure-copy-btn.copied {
            opacity: 1;
            background: rgba(60, 120, 80, 0.85);
            border-color: rgba(152, 195, 121, 0.5);
        }
        .figure-wrapper .figure-copy-btn.copied svg {
            stroke: #fff;
        }
        .figure-wrapper .figure-expand-btn {
            position: absolute;
            top: 8px;
            right: 42px;
            width: 28px;
            height: 28px;
            background: rgba(0,0,0,0.6);
            border: 1px solid rgba(255,255,255,0.15);
            border-radius: 6px;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            opacity: 0;
            transition: opacity 0.2s;
            padding: 4px;
            z-index: 2;
        }
        .figure-wrapper:hover .figure-expand-btn {
            opacity: 0.75;
        }
        .figure-wrapper .figure-expand-btn:hover {
            opacity: 1;
            background: rgba(0,0,0,0.8);
            border-color: rgba(255,255,255,0.3);
        }
        .figure-wrapper .figure-expand-btn svg {
            width: 16px;
            height: 16px;
            fill: none;
            stroke: #ccc;
            stroke-width: 2;
            stroke-linecap: round;
            stroke-linejoin: round;
        }
        .figure-modal-overlay {
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background-color: rgba(0, 0, 0, 0.45);
            backdrop-filter: blur(5px);
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 9999;
            cursor: zoom-out;
            opacity: 0;
            transition: opacity 0.3s ease;
        }
        .figure-modal-overlay.active {
            opacity: 1;
        }
        .figure-modal-content {
            max-width: 90%;
            max-height: 90vh;
            transform: scale(0.95);
            transition: transform 0.3s ease;
        }
        .figure-modal-overlay.active .figure-modal-content {
            transform: scale(1);
        }
        .figure-modal-content img {
            max-width: 100%;
            max-height: 88vh;
            object-fit: contain;
            border-radius: 8px;
            border: 1px solid rgba(255, 255, 255, 0.08);
            box-shadow:
                0 2px 8px rgba(0, 0, 0, 0.5),
                0 8px 24px rgba(0, 0, 0, 0.4),
                0 20px 60px rgba(0, 0, 0, 0.3);
        }
        .figure-modal-close {
            position: absolute;
            top: 20px;
            right: 20px;
            width: 36px;
            height: 36px;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            color: white;
            background-color: rgba(0, 0, 0, 0.5);
            border-radius: 50%;
            border: none;
            font-size: 22px;
            opacity: 0.8;
            transition: opacity 0.2s ease, transform 0.2s ease;
        }
        .figure-modal-close:hover {
            opacity: 1;
            transform: scale(1.1);
        }
        .figure-tabbed {
            margin-top: 12px;
        }
        .figure-tab-bar {
            display: flex;
            background: rgba(255,255,255,0.02);
            border-bottom: 1px solid rgba(255,255,255,0.06);
        }
        .figure-tab {
            padding: 5px 14px;
            font-size: 0.7rem;
            letter-spacing: 0.04em;
            color: var(--text-dim);
            background: transparent;
            border: none;
            cursor: pointer;
            transition: color 0.2s;
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        }
        .figure-tab:hover {
            color: var(--text-muted);
        }
        .figure-tab.active {
            color: var(--text-color);
            border-bottom: 1px solid var(--text-color);
            margin-bottom: -1px;
        }
        .figure-panel {
            display: none;
        }
        .figure-panel.active {
            display: block;
        }
        .figure-data-view {
            padding: 12px 16px;
            font-family: 'SF Mono', 'Fira Code', Consolas, 'Courier New', monospace;
            font-size: 0.8rem;
            line-height: 1.6;
            color: var(--text-muted);
        }

        .side-effect-item {
            padding: 4px 12px;
            margin-top: 6px;
            background: rgba(255, 255, 255, 0.03);
            border: 1px solid var(--border-color);
            border-radius: 6px;
            font-family: 'SF Mono', 'Fira Code', Consolas, 'Courier New', monospace;
            font-size: 0.8rem;
            line-height: 1.6;
            color: var(--text-muted);
        }

        .side-effect-item pre {
            margin: 0;
            padding: 0;
            background: transparent;
            border: none;
            border-radius: 0;
        }

        blockquote {
            border-left: 3px solid #3a404f;
            border-radius: 0 8px 8px 0;
            margin: 1.5em 0;
            padding: 1em 1.2em;
            background: rgba(255, 255, 255, 0.045);
            color: var(--text-muted);
            font-size: 0.94em;
            line-height: 1.65;
        }

        blockquote p {
            margin: 0;
        }

        blockquote p + p {
            margin-top: 0.6em;
        }

        /* Obsidian-style callout boxes */
        .callout {
            border-radius: 8px;
            border-left: 3px solid;
            margin: 1.5em 0;
            padding: 1em 1.2em;
            background: transparent;
        }
        .callout-header {
            display: flex;
            align-items: center;
            gap: 0.5em;
            margin-bottom: 0.6em;
        }
        .callout-icon {
            flex-shrink: 0;
            opacity: 0.7;
            display: flex;
            align-items: center;
        }
        .callout-icon svg {
            display: block;
        }
        .callout-title {
            font-weight: 600;
            font-size: 0.95em;
        }
        .callout-body {
            color: var(--text-dim);
            font-size: 0.92em;
            line-height: 1.6;
        }
        .callout-body code {
            background: rgba(255,255,255,0.06);
            padding: 0.15em 0.4em;
            border-radius: 3px;
            font-size: 0.9em;
        }

        /* Tip - blue */
        .callout-tip {
            border-color: #4a9eff;
            background: rgba(74, 158, 255, 0.06);
        }
        .callout-tip .callout-header { color: #4a9eff; }

        /* Info/Note - blue */
        .callout-info {
            border-color: #4a9eff;
            background: rgba(74, 158, 255, 0.06);
        }
        .callout-info .callout-header { color: #4a9eff; }

        /* Warning/Caution - orange */
        .callout-warning {
            border-color: #e8a838;
            background: rgba(232, 168, 56, 0.06);
        }
        .callout-warning .callout-header { color: #e8a838; }

        /* Danger/Error - red */
        .callout-danger {
            border-color: #e85454;
            background: rgba(232, 84, 84, 0.06);
        }
        .callout-danger .callout-header { color: #e85454; }

        /* Success/Check - green */
        .callout-success {
            border-color: #4eca8b;
            background: rgba(78, 202, 139, 0.06);
        }
        .callout-success .callout-header { color: #4eca8b; }

        ul, ol {
            padding-left: 1.5em;
            color: var(--text-dim);
        }

        li {
            margin: 0.5em 0;
        }

        /* Task list checkbox styling */
        input[type="checkbox"] {
            appearance: none;
            -webkit-appearance: none;
            width: 16px;
            height: 16px;
            border: 2px solid var(--text-dim);
            border-radius: 3px;
            margin-right: 8px;
            vertical-align: middle;
            position: relative;
            cursor: pointer;
            transition: all 0.2s ease;
        }

        input[type="checkbox"]:hover {
            border-color: var(--text-muted);
        }

        input[type="checkbox"]:checked {
            background-color: #3d8b40;
            border-color: #357a38;
        }

        input[type="checkbox"]:checked::after {
            content: '✓';
            position: absolute;
            top: -2px;
            left: 2px;
            font-size: 12px;
            font-weight: bold;
            color: #fff;
        }

        li:has(input[type="checkbox"]:checked) {
            color: var(--text-muted);
        }

        .table-wrapper {
            margin: 1.5em 0;
            width: fit-content;
            min-width: 100%;
            max-width: 100vw;
            margin-left: auto;
            margin-right: auto;
            position: relative;
            left: 50%;
            transform: translateX(-50%);
        }

        .table-wrapper table {
            margin: 0 auto;
            width: auto;
            min-width: 50%;
        }

        table {
            border-collapse: collapse;
            width: 100%;
            margin: 1.5em 0;
        }

        th, td {
            border: 1px solid var(--border-color);
            padding: 10px 14px;
            text-align: left;
            color: var(--text-dim);
        }

        th {
            background-color: var(--code-bg);
            font-weight: 400;
            color: var(--text-muted);
            letter-spacing: 0.05em;
        }

        hr {
            border: none;
            height: 1.5px;
            background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.15), transparent);
            margin: 3rem 0;
        }

        img {
            max-width: 100%;
            height: auto;
            border-radius: 6px;
        }

        /* Image container with copy button overlay */
        .image-container {
            position: relative;
            display: inline-block;
        }

        .obsidian-image-missing {
            display: inline-flex;
            align-items: center;
            gap: 7px;
            max-width: 100%;
            padding: 5px 8px;
            border: 1px solid rgba(245, 158, 11, 0.22);
            border-radius: 6px;
            background: rgba(245, 158, 11, 0.06);
            color: var(--text-muted);
            font-size: 0.84em;
        }

        .obsidian-image-missing code {
            overflow-wrap: anywhere;
            color: inherit;
        }

        .obsidian-image-missing-indicator {
            color: rgba(245, 158, 11, 0.78);
            font-size: 0.78em;
            white-space: nowrap;
        }

        .image-copy-btn {
            position: absolute;
            top: 8px;
            right: 8px;
            width: 28px;
            height: 28px;
            background: transparent;
            border: none;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            opacity: 0.55;
            transition: opacity 0.2s;
            padding: 4px;
        }

        .image-container:hover .image-copy-btn {
            opacity: 0.75;
        }

        .image-copy-btn:hover {
            opacity: 1 !important;
        }

        .image-copy-btn svg {
            width: 18px;
            height: 18px;
            fill: none;
            stroke: #888;
            stroke-width: 2;
            stroke-linecap: round;
            stroke-linejoin: round;
            filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.5));
        }

        .image-copy-btn:hover svg {
            stroke: #ccc;
        }

        .image-copy-btn.copied {
            background: rgba(60, 120, 80, 0.85);
            border-radius: 6px;
        }

        .image-copy-btn.copied svg {
            stroke: #fff;
        }

        strong {
            font-weight: 500;
            color: #aaa;
        }

        em {
            font-style: italic;
            color: var(--text-muted);
        }
        
        /* Modal styles for expanded HTML view */
        .html-modal-overlay {
            display: none;
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            bottom: 0;
            background: rgba(0, 0, 0, 0.9);
            z-index: 10000;
            align-items: center;
            justify-content: center;
            padding: 20px;
        }
        
        .html-modal-overlay.active {
            display: flex;
        }
        
        .html-modal-content {
            width: 95%;
            height: 95%;
            background: #fff;
            border-radius: 8px;
            overflow: hidden;
            position: relative;
        }
        
        .html-modal-close {
            position: absolute;
            top: 10px;
            right: 10px;
            width: 36px;
            height: 36px;
            background: rgba(0, 0, 0, 0.7);
            border: none;
            border-radius: 50%;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 10001;
            transition: background 0.2s;
        }
        
        .html-modal-close:hover {
            background: rgba(0, 0, 0, 0.9);
        }
        
        .html-modal-close svg {
            width: 20px;
            height: 20px;
            stroke: #fff;
            stroke-width: 2;
        }
        
        .html-modal-iframe {
            width: 100%;
            height: 100%;
            border: none;
        }
        
        /* Expand button for HTML blocks */
        .html-expand-btn {
            position: absolute;
            top: 8px;
            right: 8px;
            width: 28px;
            height: 28px;
            background: rgba(0, 0, 0, 0.5);
            border: none;
            border-radius: 4px;
            cursor: pointer;
            display: flex;
            align-items: center;
            justify-content: center;
            opacity: 0.6;
            transition: opacity 0.2s, background 0.2s;
            z-index: 10;
        }
        
        .html-expand-btn:hover {
            opacity: 1;
            background: rgba(0, 0, 0, 0.7);
        }
        
        .html-expand-btn svg {
            width: 16px;
            height: 16px;
            stroke: #fff;
            stroke-width: 2;
            fill: none;
        }
        
        .html-rendered {
            position: relative;
        }
        
        /* Excalidraw expand button in tabs bar */
        .excalidraw-expand-btn {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 4px 8px;
            margin-right: 6px;
            font-size: 11px;
            color: rgba(255, 255, 255, 0.5);
            background: transparent;
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-radius: 4px;
            cursor: pointer;
            transition: all 0.2s ease;
        }
        
        .excalidraw-expand-btn:hover {
            color: rgba(255, 255, 255, 0.9);
            background: rgba(255, 255, 255, 0.05);
            border-color: rgba(255, 255, 255, 0.2);
        }

        .excalidraw-expand-btn.active {
            color: #61afef;
            background: rgba(97, 175, 239, 0.1);
            border-color: rgba(97, 175, 239, 0.3);
        }

        .excalidraw-expand-btn svg {
            width: 16px;
            height: 16px;
            stroke: currentColor;
            stroke-width: 2;
            fill: none;
        }
        
        /* Svelte expand button in tabs bar */
        .svelte-expand-btn {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 4px 8px;
            margin-right: 6px;
            font-size: 11px;
            color: rgba(255, 255, 255, 0.5);
            background: transparent;
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-radius: 4px;
            cursor: pointer;
            transition: all 0.2s ease;
        }

        .svelte-expand-btn:hover {
            color: rgba(255, 255, 255, 0.9);
            background: rgba(255, 255, 255, 0.05);
            border-color: rgba(255, 255, 255, 0.2);
        }

        .svelte-expand-btn svg {
            width: 12px;
            height: 12px;
            stroke: currentColor;
            stroke-width: 2;
            fill: none;
        }

        /* Compile All Svelte button */
        .compile-all-trigger {
            position: fixed;
            top: 96px;
            right: 16px;
            display: none;
            align-items: center;
            justify-content: center;
            width: 32px;
            height: 32px;
            background: rgba(255, 255, 255, 0.03);
            border: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: 8px;
            color: rgba(255, 255, 255, 0.3);
            cursor: pointer;
            transition: all 0.2s ease;
            z-index: 100;
            opacity: 0.7;
        }

        .compile-all-trigger.visible {
            display: flex;
        }

        .compile-all-trigger:hover {
            opacity: 1;
            background: rgba(255, 255, 255, 0.06);
            color: #98c379;
            border-color: rgba(152, 195, 121, 0.3);
        }

        .compile-all-trigger svg {
            width: 17px;
            height: 17px;
        }

        /* Export to Jupyter button */
        .export-jupyter-trigger {
            position: fixed;
            top: 56px;
            right: 16px;
            display: flex;
            align-items: center;
            justify-content: center;
            width: 32px;
            height: 32px;
            background: rgba(255, 255, 255, 0.03);
            border: 1px solid rgba(255, 255, 255, 0.06);
            border-radius: 8px;
            color: rgba(255, 255, 255, 0.35);
            cursor: pointer;
            transition: all 0.2s ease;
            z-index: 100;
        }

        .export-jupyter-trigger:hover {
            background: rgba(255, 255, 255, 0.06);
            color: rgba(255, 255, 255, 0.7);
            border-color: rgba(255, 255, 255, 0.12);
        }

        .export-jupyter-trigger svg {
            width: 16px;
            height: 16px;
        }

        /* Export to HTML button */
        .export-html-trigger {
            position: fixed;
            top: 136px;
            right: 16px;
            display: flex;
            align-items: center;
            justify-content: center;
            width: 32px;
            height: 32px;
            background: rgba(255, 255, 255, 0.03);
            border: 1px solid rgba(255, 255, 255, 0.06);
            border-radius: 8px;
            color: rgba(255, 255, 255, 0.35);
            cursor: pointer;
            transition: all 0.2s ease;
            z-index: 100;
        }

        .export-html-trigger:hover {
            background: rgba(255, 255, 255, 0.06);
            color: rgba(255, 255, 255, 0.7);
            border-color: rgba(255, 255, 255, 0.12);
        }

        .export-html-trigger svg {
            width: 16px;
            height: 16px;
        }

        /* Export HTML Modal */
        .export-html-overlay {
            display: none;
            position: fixed;
            top: 0; left: 0;
            width: 100%; height: 100%;
            background: rgba(0, 0, 0, 0.6);
            z-index: 2000;
            align-items: center;
            justify-content: center;
        }
        .export-html-overlay.active {
            display: flex;
        }
        .export-html-modal {
            background: #1a1a1a;
            border: 1px solid #333;
            border-radius: 12px;
            padding: 24px;
            max-width: 600px;
            width: 90%;
            max-height: 80vh;
            overflow-y: auto;
        }
        .export-html-modal h3 {
            margin: 0 0 16px 0;
            color: #fafafa;
            font-size: 0.95rem;
            font-weight: 500;
        }
        .export-component-row {
            display: flex;
            align-items: center;
            gap: 12px;
            padding: 10px 12px;
            margin: 6px 0;
            background: #111;
            border-radius: 8px;
            border: 1px solid #222;
        }
        .export-component-label {
            flex: 1;
            font-family: 'SF Mono', SFMono-Regular, Consolas, monospace;
            font-size: 0.7rem;
            color: #888;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .export-component-status {
            font-size: 0.65rem;
            padding: 2px 8px;
            border-radius: 4px;
            white-space: nowrap;
        }
        .export-component-status.rendered {
            background: rgba(76, 175, 80, 0.15);
            color: #4caf50;
        }
        .export-component-status.not-rendered {
            background: rgba(255, 255, 255, 0.05);
            color: #666;
        }
        .export-mode-toggle {
            display: flex;
            gap: 2px;
        }
        .export-mode-btn {
            padding: 3px 8px;
            font-size: 0.65rem;
            border: 1px solid #333;
            border-radius: 4px;
            background: transparent;
            color: #888;
            cursor: pointer;
            transition: all 0.15s ease;
        }
        .export-mode-btn:hover:not(.disabled) {
            background: rgba(255, 255, 255, 0.05);
        }
        .export-mode-btn.active {
            background: rgba(255, 255, 255, 0.1);
            border-color: #555;
            color: #fafafa;
        }
        .export-mode-btn.disabled {
            opacity: 0.3;
            cursor: not-allowed;
            pointer-events: none;
        }
        .export-modal-actions {
            display: flex;
            gap: 10px;
            justify-content: flex-end;
            margin-top: 18px;
        }
        .export-modal-btn {
            padding: 7px 16px;
            border-radius: 6px;
            border: 1px solid #333;
            background: transparent;
            color: #ccc;
            cursor: pointer;
            font-size: 0.75rem;
            transition: all 0.15s ease;
        }
        .export-modal-btn.primary {
            background: rgba(255, 255, 255, 0.1);
            border-color: #555;
            color: #fafafa;
        }
        .export-modal-btn:hover {
            background: rgba(255, 255, 255, 0.08);
        }

        /* Settings Drawer Styles */
        .drawer-trigger {
            position: fixed;
            top: 16px;
            right: 16px;
            display: flex;
            align-items: center;
            justify-content: center;
            width: 32px;
            height: 32px;
            background: rgba(255, 255, 255, 0.03);
            border: 1px solid rgba(255, 255, 255, 0.06);
            border-radius: 8px;
            color: rgba(255, 255, 255, 0.4);
            cursor: pointer;
            transition: all 0.2s ease;
            z-index: 100;
        }
        
        .drawer-trigger:hover {
            background: rgba(255, 255, 255, 0.06);
            color: rgba(255, 255, 255, 0.7);
            border-color: rgba(255, 255, 255, 0.1);
        }
        
        .drawer-trigger svg {
            width: 18px;
            height: 18px;
        }
        
        .drawer-overlay {
            display: none;
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            bottom: 0;
            background: rgba(0, 0, 0, 0.5);
            z-index: 999;
        }
        
        .drawer-overlay.active {
            display: block;
            animation: fadeIn 0.2s ease;
        }
        
        @keyframes fadeIn {
            from { opacity: 0; }
            to { opacity: 1; }
        }
        
        .drawer-panel {
            position: fixed;
            top: 0;
            right: 0;
            width: 320px;
            height: 100%;
            background: linear-gradient(180deg, #0d0d12 0%, #08080c 100%);
            border-left: 1px solid rgba(255, 255, 255, 0.06);
            z-index: 1000;
            display: flex;
            flex-direction: column;
            font-family: -apple-system, BlinkMacSystemFont, sans-serif;
            transform: translateX(100%);
            transition: transform 0.25s ease;
        }
        
        .drawer-panel.active {
            transform: translateX(0);
            animation: slideIn 0.25s ease;
        }
        
        @keyframes slideIn {
            from { transform: translateX(100%); }
            to { transform: translateX(0); }
        }
        
        .drawer-header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 20px 24px;
            border-bottom: 1px solid rgba(255, 255, 255, 0.05);
        }
        
        .drawer-header h3 {
            margin: 0;
            font-size: 15px;
            font-weight: 600;
            color: rgba(255, 255, 255, 0.9);
        }
        
        .close-btn {
            width: 28px;
            height: 28px;
            background: rgba(255, 255, 255, 0.03);
            border: none;
            border-radius: 6px;
            color: rgba(255, 255, 255, 0.5);
            font-size: 18px;
            cursor: pointer;
        }
        
        .close-btn:hover {
            background: rgba(255, 255, 255, 0.08);
            color: rgba(255, 255, 255, 0.8);
        }
        
        .drawer-body {
            flex: 1;
            overflow-y: auto;
            padding: 16px 0;
        }
        
        .accordion-section {
            border-bottom: 1px solid rgba(255, 255, 255, 0.03);
        }
        
        .accordion-header {
            display: flex;
            justify-content: space-between;
            padding: 16px 24px;
            color: rgba(255, 255, 255, 0.7);
            font-size: 14px;
            font-weight: 500;
            cursor: pointer;
            transition: background 0.15s ease;
        }
        
        .accordion-header:hover {
            background: rgba(255, 255, 255, 0.02);
        }
        
        .accordion-header.expanded {
            color: #8ab4f8;
        }
        
        .accordion-icon {
            color: rgba(255, 255, 255, 0.3);
        }
        
        .accordion-content {
            padding: 0 24px 20px;
            animation: slideDown 0.2s ease;
        }
        
        @keyframes slideDown {
            from { opacity: 0; transform: translateY(-8px); }
            to { opacity: 1; transform: translateY(0); }
        }
        
        .subsection {
            margin-bottom: 16px;
        }
        
        .subsection-label {
            display: block;
            font-size: 11px;
            color: rgba(255, 255, 255, 0.4);
            text-transform: uppercase;
            letter-spacing: 1px;
            margin-bottom: 10px;
        }
        
        .field {
            margin-bottom: 12px;
        }
        
        .field label {
            display: block;
            font-size: 12px;
            color: rgba(255, 255, 255, 0.4);
            margin-bottom: 6px;
        }
        
        .field input, .field select {
            width: 100%;
            padding: 10px 12px;
            background: rgba(255, 255, 255, 0.03);
            border: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: 8px;
            color: rgba(255, 255, 255, 0.9);
            font-size: 13px;
            box-sizing: border-box;
        }
        
        .field input:focus, .field select:focus {
            outline: none;
            border-color: rgba(138, 180, 248, 0.4);
        }
        
        .field input::placeholder {
            color: rgba(255, 255, 255, 0.3);
        }
        
        .checkbox-row {
            display: flex;
            align-items: center;
            gap: 10px;
            padding: 8px 0;
            color: rgba(255, 255, 255, 0.6);
            font-size: 13px;
            cursor: pointer;
        }
        
        .checkbox-row input[type="checkbox"] {
            width: 16px;
            height: 16px;
            accent-color: #8ab4f8;
            cursor: pointer;
        }

        /* Find bar */
        .find-bar {
            position: fixed;
            top: -50px;
            left: 50%;
            transform: translateX(-50%);
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 6px 10px;
            background: #1a1a22;
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-top: none;
            border-radius: 0 0 10px 10px;
            box-shadow: 0 4px 20px rgba(0, 0, 0, 0.5);
            z-index: 2000;
            transition: top 0.2s ease;
            font-family: -apple-system, BlinkMacSystemFont, sans-serif;
        }

        .find-bar.active {
            top: 0;
        }

        .find-bar input {
            width: 240px;
            padding: 5px 8px;
            background: rgba(255, 255, 255, 0.06);
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-radius: 5px;
            color: #fafafa;
            font-size: 13px;
            font-family: -apple-system, BlinkMacSystemFont, sans-serif;
            outline: none;
        }

        .find-bar input:focus {
            border-color: rgba(138, 180, 248, 0.4);
        }

        .find-bar input::placeholder {
            color: rgba(255, 255, 255, 0.25);
        }

        .find-bar-count {
            font-size: 12px;
            color: rgba(255, 255, 255, 0.4);
            min-width: 55px;
            text-align: center;
            white-space: nowrap;
            user-select: none;
        }

        .find-bar-btn {
            display: flex;
            align-items: center;
            justify-content: center;
            width: 26px;
            height: 26px;
            background: none;
            border: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: 5px;
            color: rgba(255, 255, 255, 0.5);
            cursor: pointer;
            transition: all 0.15s ease;
            padding: 0;
        }

        .find-bar-btn:hover {
            background: rgba(255, 255, 255, 0.08);
            color: rgba(255, 255, 255, 0.8);
            border-color: rgba(255, 255, 255, 0.15);
        }

        .find-bar-btn svg {
            width: 14px;
            height: 14px;
        }

        .find-highlight {
            background: rgba(255, 215, 0, 0.35);
            border-radius: 2px;
            box-shadow: 0 0 0 1px rgba(255, 215, 0, 0.2);
        }

        .find-highlight-current {
            background: rgba(255, 165, 0, 0.6);
            border-radius: 2px;
            box-shadow: 0 0 0 2px rgba(255, 165, 0, 0.4);
        }
    </style>
</head>
<body>
    <!-- Find bar -->
    <div id="find-bar" class="find-bar">
        <input id="find-input" type="text" placeholder="Find in preview..." spellcheck="false" autocomplete="off" />
        <span id="find-count" class="find-bar-count"></span>
        <button class="find-bar-btn" onclick="findPrev()" title="Previous match (Shift+Enter)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"></polyline></svg>
        </button>
        <button class="find-bar-btn" onclick="findNext()" title="Next match (Enter)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
        </button>
        <button class="find-bar-btn" onclick="closeFindBar()" title="Close (Escape)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>
    </div>

    <!-- Modal for expanded HTML view -->
    <div id="html-modal" class="html-modal-overlay">
        <div class="html-modal-content">
            <button class="html-modal-close" onclick="closeHtmlModal()">
                <svg viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
            </button>
            <iframe id="html-modal-frame" class="html-modal-iframe" sandbox="allow-scripts"></iframe>
        </div>
    </div>

    <!-- Export HTML Modal (per-component Svelte selection) -->
    <div id="export-html-overlay" class="export-html-overlay">
        <div class="export-html-modal">
            <h3>Export HTML — Svelte Components</h3>
            <div id="export-component-list"></div>
            <div class="export-modal-actions">
                <button class="export-modal-btn" onclick="compileUnrenderedForExport()">Compile Unrendered</button>
                <button class="export-modal-btn" onclick="closeExportHtmlModal()">Cancel</button>
                <button class="export-modal-btn primary" onclick="confirmExportHtml()">Export</button>
            </div>
        </div>
    </div>
    
    <!-- Compile All Svelte Button -->
    <button class="compile-all-trigger" onclick="window.compileAllSvelte()" title="Compile all Svelte components">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polygon points="3 5 13 12 3 19 3 5" fill="currentColor" stroke="none" opacity="0.8"></polygon>
            <polygon points="12 5 22 12 12 19 12 5" fill="currentColor" stroke="none" opacity="0.8"></polygon>
        </svg>
    </button>

    <!-- Export to Jupyter Button -->
    <button class="export-jupyter-trigger" onclick="exportToJupyter()" title="Export as Jupyter Notebook">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
            <polyline points="14 2 14 8 20 8"></polyline>
            <line x1="12" y1="18" x2="12" y2="12"></line>
            <polyline points="9 15 12 18 15 15"></polyline>
        </svg>
    </button>

    <!-- Export to HTML Button -->
    <button class="export-html-trigger" onclick="exportToHtml()" title="Export as self-contained HTML">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 4l4 16"></path>
            <path d="M20 4l-4 16"></path>
            <path d="M7 9h10"></path>
            <path d="M7 15h10"></path>
        </svg>
    </button>

    <!-- Settings Trigger Button -->
    <button class="drawer-trigger" onclick="openSettingsDrawer()" title="Document Settings">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
            <line x1="4" y1="6" x2="20" y2="6"/>
            <circle cx="8" cy="6" r="2" fill="currentColor"/>
            <line x1="4" y1="12" x2="20" y2="12"/>
            <circle cx="16" cy="12" r="2" fill="currentColor"/>
            <line x1="4" y1="18" x2="20" y2="18"/>
            <circle cx="10" cy="18" r="2" fill="currentColor"/>
        </svg>
    </button>
    
    <!-- Settings Drawer Overlay -->
    <div id="drawer-overlay" class="drawer-overlay" onclick="closeSettingsDrawer()"></div>
    
    <!-- Settings Drawer Panel -->
    <div id="drawer-panel" class="drawer-panel">
        <div class="drawer-header">
            <h3>Document Settings</h3>
            <button class="close-btn" onclick="closeSettingsDrawer()">×</button>
        </div>
        
        <div class="drawer-body">
            <!-- General Section -->
            <div class="accordion-section">
                <div class="accordion-header expanded" id="general-header" onclick="toggleSection('general')">
                    <span>General</span>
                    <span class="accordion-icon" id="general-icon">−</span>
                </div>
                <div class="accordion-content" id="general-content">
                    <span class="subsection-label" style="opacity: 0.5; font-style: italic;">No settings yet</span>
                </div>
            </div>
            
            <!-- Languages Section -->
            <div class="accordion-section">
                <div class="accordion-header expanded" id="languages-header" onclick="toggleSection('languages')">
                    <span>Languages</span>
                    <span class="accordion-icon" id="languages-icon">−</span>
                </div>
                <div class="accordion-content" id="languages-content">
                    <!-- Svelte Subsection -->
                    <div class="subsection">
                        <span class="subsection-label">Svelte</span>
                        <label class="checkbox-row">
                            <input type="checkbox" id="svelte-persist" ${documentSettings.svelte?.persist_output ? 'checked' : ''} />
                            <span>Persist rendered output</span>
                        </label>
                    </div>
                    
                    <!-- Python Subsection -->
                    <div class="subsection">
                        <span class="subsection-label">Python</span>
                        <label class="checkbox-row">
                            <input type="checkbox" id="python-persist-output" ${documentSettings.python?.persist_output ? 'checked' : ''} />
                            <span>Persist Output</span>
                        </label>
                        <label class="checkbox-row">
                            <input type="checkbox" id="python-persist-side-effects" ${documentSettings.python?.persist_side_effects ? 'checked' : ''} />
                            <span>Persist logged Side Effects</span>
                        </label>
                    </div>
                    
                    <!-- Rust Subsection -->
                    <div class="subsection">
                        <span class="subsection-label">Rust</span>
                        <label class="checkbox-row">
                            <input type="checkbox" id="rust-persist-output" ${documentSettings.rust?.persist_output ? 'checked' : ''} />
                            <span>Persist Output</span>
                        </label>
                        <label class="checkbox-row">
                            <input type="checkbox" id="rust-persist-side-effects" ${documentSettings.rust?.persist_side_effects ? 'checked' : ''} />
                            <span>Persist logged Side Effects</span>
                        </label>
                    </div>
                    
                    <!-- TypeScript Subsection -->
                    <div class="subsection">
                        <span class="subsection-label">TypeScript</span>
                        <span style="font-size: 12px; color: rgba(255,255,255,0.3); font-style: italic;">No settings yet</span>
                    </div>
                </div>
            </div>
        </div>
    </div>
    
    <script>
        // The renderer escapes the document. In case something gets through, parse it where nothing runs or loads,
        // remove what could run, and only then put it in the page.
        function inertNodes(html) {
            const doc = new DOMParser().parseFromString(html, 'text/html');
            doc.querySelectorAll('script, style, link, meta, base, template, object, embed, set, animate, iframe:not([sandbox])')
                .forEach(el => el.remove());
            doc.querySelectorAll('*').forEach(el => Array.from(el.attributes).forEach(attribute => {
                const value = attribute.value.replace(/[\\u0000-\\u0020]/g, '');
                if (/^on|^srcdoc$/i.test(attribute.name) || /^(javascript|vbscript):/i.test(value)) el.removeAttribute(attribute.name);
            }));
            const content = doc.createRange();
            content.selectNodeContents(doc.body);
            return content.extractContents();
        }
        document.currentScript.before(inertNodes(${documentHtmlJson}));

        // Acquire VS Code API for messaging
        const vscode = acquireVsCodeApi();

        // Document settings from frontmatter
        const documentSettings = ${documentSettingsJson};

        async function copyEntityDescriptor(button) {
            var value = button.dataset.identity || '';
            if (!value) return;
            try {
                await navigator.clipboard.writeText(value);
                button.classList.add('copied');
                window.setTimeout(function() { button.classList.remove('copied'); }, 900);
            } catch (error) {
                console.error('Could not copy entity descriptor:', error);
            }
        }

        function formatLocalTime(timestamp) {
            var date = new Date(timestamp);
            if (!Number.isFinite(date.getTime()) || !Intl || !Intl.DateTimeFormat) return null;
            try {
                var timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
                var parts = new Intl.DateTimeFormat(undefined, {
                    day: 'numeric', month: 'short', year: 'numeric',
                    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: timeZone
                }).formatToParts(date).reduce(function(result, part) { result[part.type] = part.value; return result; }, {});
                var zonePart = new Intl.DateTimeFormat(undefined, { timeZone: timeZone, timeZoneName: 'short' })
                    .formatToParts(date).find(function(part) { return part.type === 'timeZoneName'; });
                return {
                    label: parts.day + ' ' + parts.month + ' ' + parts.year + ' · ' + parts.hour + ':' + parts.minute + ':' + parts.second,
                    zone: zonePart ? zonePart.value : timeZone,
                    zoneTitle: timeZone
                };
            } catch (error) {
                return null;
            }
        }

        function updateLocalizedTimes() {
            document.querySelectorAll('.frontmatter-time').forEach(function(element) {
                var formatted = formatLocalTime(element.dateTime);
                if (!formatted) return;
                var label = element.querySelector('.frontmatter-time-label');
                var zone = element.querySelector('.frontmatter-time-zone');
                if (label) label.textContent = formatted.label;
                if (zone) { zone.textContent = formatted.zone; zone.title = formatted.zoneTitle; }
            });
        }

        function formatRelativeTime(timestamp) {
            var target = new Date(timestamp).getTime();
            if (!Number.isFinite(target)) return '';

            var seconds = Math.round((Date.now() - target) / 1000);
            var future = seconds < 0;
            var elapsed = Math.abs(seconds);
            if (elapsed < 45) return future ? 'in a moment' : 'just now';

            var value;
            var unit;
            if (elapsed < 60 * 60) {
                value = Math.max(1, Math.round(elapsed / 60));
                unit = 'min';
            } else if (elapsed < 24 * 60 * 60) {
                value = Math.round(elapsed / (60 * 60));
                unit = value === 1 ? 'hour' : 'hours';
            } else if (elapsed < 30 * 24 * 60 * 60) {
                value = Math.round(elapsed / (24 * 60 * 60));
                unit = value === 1 ? 'day' : 'days';
            } else if (elapsed < 365 * 24 * 60 * 60) {
                value = Math.round(elapsed / (30.4375 * 24 * 60 * 60));
                unit = value === 1 ? 'month' : 'months';
            } else {
                value = Math.round(elapsed / (365.25 * 24 * 60 * 60));
                unit = value === 1 ? 'year' : 'years';
            }
            return future ? 'in ' + value + ' ' + unit : value + ' ' + unit + ' ago';
        }

        function updateRelativeTimes() {
            document.querySelectorAll('.frontmatter-relative-time').forEach(function(element) {
                element.textContent = formatRelativeTime(element.dataset.timestamp || '');
            });
        }

        updateLocalizedTimes();
        updateRelativeTimes();
        setInterval(function() {
            updateLocalizedTimes();
            updateRelativeTimes();
        }, 60000);

        // Source line numbers for each code block (indexed by pre element order)
        const blockSourceLines = ${blockSourceLinesJson};

        // Excalidraw inline editor URIs (loaded on demand)
        var excalidrawEditorJsUrl = '${excalidrawEditorJsUri}';
        var excalidrawEditorCssUrl = '${excalidrawEditorCssUri}';
        var excalidrawEditorBaseUrl = '${excalidrawEditorBaseUri}';
        var excalidrawEditorLoaded = false;
        var excalidrawEditorLoading = null;
        var activeInlineEditor = null; // { blockId, handle, container }

        function loadExcalidrawEditor() {
            if (excalidrawEditorLoaded) return Promise.resolve();
            if (excalidrawEditorLoading) return excalidrawEditorLoading;
            excalidrawEditorLoading = new Promise(function(resolve, reject) {
                // Load CSS
                var link = document.createElement('link');
                link.rel = 'stylesheet';
                link.href = excalidrawEditorCssUrl;
                document.head.appendChild(link);
                // Set asset path for dynamic imports
                window.EXCALIDRAW_ASSET_PATH = excalidrawEditorBaseUrl + '/';
                // Load JS module
                var script = document.createElement('script');
                script.type = 'module';
                script.src = excalidrawEditorJsUrl;
                script.onload = function() {
                    // The module needs a moment to execute and set window.mountExcalidraw
                    var attempts = 0;
                    var check = function() {
                        if (window.mountExcalidraw) {
                            excalidrawEditorLoaded = true;
                            resolve();
                        } else if (attempts < 50) {
                            attempts++;
                            setTimeout(check, 100);
                        } else {
                            reject(new Error('mountExcalidraw not available after loading'));
                        }
                    };
                    check();
                };
                script.onerror = function() { reject(new Error('Failed to load excalidraw editor')); };
                document.head.appendChild(script);
            });
            return excalidrawEditorLoading;
        }

        function closeActiveInlineEditor(save) {
            if (!activeInlineEditor) return;
            var editor = activeInlineEditor;
            activeInlineEditor = null;

            if (save && editor.handle && editor.handle.latestData) {
                vscode.postMessage({
                    type: 'saveInlineExcalidraw',
                    data: editor.handle.latestData,
                    blockId: editor.blockId
                });
            }

            // Unmount React
            if (window.unmountExcalidraw && editor.handle) {
                window.unmountExcalidraw(editor.handle);
            }

            // Remove editor div and resize handle, show rendered area
            var editorDiv = editor.container.querySelector('.excalidraw-inline-editor');
            if (editorDiv) {
                // Remove the resize handle that follows the editor div
                var nextEl = editorDiv.nextElementSibling;
                if (nextEl && nextEl.classList.contains('preview-resize-handle')) {
                    nextEl.remove();
                }
                editorDiv.remove();
            }
            var rendered = editor.container.querySelector('.excalidraw-rendered');
            if (rendered) rendered.style.display = '';

            // Reset edit button
            var editBtn = editor.container.querySelector('.excalidraw-edit-btn');
            if (editBtn) {
                editBtn.classList.remove('active');
                editBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg>';
                editBtn.title = 'Edit inline';
            }

            // Tell extension we're done editing
            vscode.postMessage({ type: 'exitInlineEdit' });
        }
        
        // Modal functions for HTML preview
        function openHtmlModal(htmlContent) {
            var modal = document.getElementById('html-modal');
            var iframe = document.getElementById('html-modal-frame');
            iframe.srcdoc = htmlContent;
            modal.classList.add('active');
            document.body.style.overflow = 'hidden';
        }
        
        function closeHtmlModal() {
            var modal = document.getElementById('html-modal');
            modal.classList.remove('active');
            document.body.style.overflow = '';
        }
        
        // --- Find in preview ---
        var _findMatches = [];
        var _findCurrentIndex = -1;
        var _findBarOpen = false;

        function openFindBar() {
            var bar = document.getElementById('find-bar');
            var input = document.getElementById('find-input');
            bar.classList.add('active');
            _findBarOpen = true;
            input.focus();
            input.select();
        }

        function closeFindBar() {
            var bar = document.getElementById('find-bar');
            bar.classList.remove('active');
            _findBarOpen = false;
            clearFindHighlights();
            document.getElementById('find-input').value = '';
            document.getElementById('find-count').textContent = '';
            _findMatches = [];
            _findCurrentIndex = -1;
        }

        function clearFindHighlights() {
            var marks = document.querySelectorAll('.find-highlight, .find-highlight-current');
            marks.forEach(function(mark) {
                var parent = mark.parentNode;
                parent.replaceChild(document.createTextNode(mark.textContent), mark);
                parent.normalize();
            });
        }

        function performFind(query) {
            clearFindHighlights();
            _findMatches = [];
            _findCurrentIndex = -1;
            var countEl = document.getElementById('find-count');

            if (!query) {
                countEl.textContent = '';
                return;
            }

            var queryLower = query.toLowerCase();
            // Walk all text nodes in body, skip the find bar itself and hidden elements
            var walker = document.createTreeWalker(
                document.body,
                NodeFilter.SHOW_TEXT,
                {
                    acceptNode: function(node) {
                        var el = node.parentElement;
                        if (!el) return NodeFilter.FILTER_REJECT;
                        if (el.closest('#find-bar')) return NodeFilter.FILTER_REJECT;
                        if (el.closest('.html-modal-overlay')) return NodeFilter.FILTER_REJECT;
                        if (el.closest('.export-html-overlay')) return NodeFilter.FILTER_REJECT;
                        if (el.closest('.drawer-panel')) return NodeFilter.FILTER_REJECT;
                        if (el.closest('.drawer-overlay')) return NodeFilter.FILTER_REJECT;
                        // Skip invisible elements
                        var style = window.getComputedStyle(el);
                        if (style.display === 'none' || style.visibility === 'hidden') return NodeFilter.FILTER_REJECT;
                        return NodeFilter.FILTER_ACCEPT;
                    }
                }
            );

            var textNodes = [];
            var node;
            while (node = walker.nextNode()) {
                if (node.textContent.toLowerCase().indexOf(queryLower) !== -1) {
                    textNodes.push(node);
                }
            }

            // Highlight matches by splitting text nodes
            textNodes.forEach(function(textNode) {
                var text = textNode.textContent;
                var lower = text.toLowerCase();
                var idx = 0;
                var fragments = [];
                var pos;
                while ((pos = lower.indexOf(queryLower, idx)) !== -1) {
                    if (pos > idx) {
                        fragments.push(document.createTextNode(text.substring(idx, pos)));
                    }
                    var mark = document.createElement('span');
                    mark.className = 'find-highlight';
                    mark.textContent = text.substring(pos, pos + query.length);
                    fragments.push(mark);
                    _findMatches.push(mark);
                    idx = pos + query.length;
                }
                if (fragments.length > 0) {
                    if (idx < text.length) {
                        fragments.push(document.createTextNode(text.substring(idx)));
                    }
                    var parent = textNode.parentNode;
                    fragments.forEach(function(frag) {
                        parent.insertBefore(frag, textNode);
                    });
                    parent.removeChild(textNode);
                }
            });

            if (_findMatches.length > 0) {
                _findCurrentIndex = 0;
                updateFindCurrent();
                countEl.textContent = '1 of ' + _findMatches.length;
            } else {
                countEl.textContent = 'No results';
            }
        }

        function updateFindCurrent() {
            _findMatches.forEach(function(m, i) {
                m.className = (i === _findCurrentIndex) ? 'find-highlight-current' : 'find-highlight';
            });
            if (_findMatches[_findCurrentIndex]) {
                _findMatches[_findCurrentIndex].scrollIntoView({ block: 'center', behavior: 'smooth' });
            }
        }

        function findNext() {
            if (_findMatches.length === 0) return;
            _findCurrentIndex = (_findCurrentIndex + 1) % _findMatches.length;
            updateFindCurrent();
            document.getElementById('find-count').textContent = (_findCurrentIndex + 1) + ' of ' + _findMatches.length;
        }

        function findPrev() {
            if (_findMatches.length === 0) return;
            _findCurrentIndex = (_findCurrentIndex - 1 + _findMatches.length) % _findMatches.length;
            updateFindCurrent();
            document.getElementById('find-count').textContent = (_findCurrentIndex + 1) + ' of ' + _findMatches.length;
        }

        // Debounced search on input
        var _findTimeout = null;
        document.getElementById('find-input').addEventListener('input', function() {
            clearTimeout(_findTimeout);
            var query = this.value;
            _findTimeout = setTimeout(function() { performFind(query); }, 150);
        });

        // Enter/Shift+Enter for next/prev in find bar
        document.getElementById('find-input').addEventListener('keydown', function(e) {
            if (e.key === 'Enter') {
                e.preventDefault();
                if (e.shiftKey) { findPrev(); } else { findNext(); }
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                closeFindBar();
            }
        });

        // Global keyboard handler
        document.addEventListener('keydown', function(e) {
            // Cmd+F / Ctrl+F → open find bar
            if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
                e.preventDefault();
                openFindBar();
                return;
            }
            if (e.key === 'Escape') {
                if (_findBarOpen) {
                    closeFindBar();
                    return;
                }
                closeHtmlModal();
                closeSettingsDrawer();
                closeExportHtmlModal();
            }
        });
        
        // Settings drawer functions
        function exportToJupyter() {
            vscode.postMessage({ type: 'exportToJupyter' });
        }

        function renderedMermaidSvgs() {
            return Array.from(document.querySelectorAll('.mermaid')).map(function(node) {
                var svg = node.querySelector('svg');
                return svg ? svg.outerHTML : null;
            });
        }

        function exportToHtml() {
            // Check for svelte components in the preview
            var svelteContainers = document.querySelectorAll('.svelte-container');
            if (svelteContainers.length === 0) {
                // No svelte components → export directly
                vscode.postMessage({ type: 'exportToHtml', svelteSelections: {}, mermaidSvgs: renderedMermaidSvgs() });
                return;
            }
            // Show modal for per-component selection
            showExportHtmlModal(svelteContainers);
        }

        function showExportHtmlModal(containers) {
            var list = document.getElementById('export-component-list');
            var blocks = window._zefCodeBlocks || {};
            list.innerHTML = '';
            containers.forEach(function(container) {
                var blockId = container.getAttribute('data-block-id');
                var sourceCode = blocks[blockId] || '';
                var iframe = container.querySelector('iframe.svelte-preview-frame');
                var isRendered = !!(iframe && iframe.srcdoc);

                var row = document.createElement('div');
                row.className = 'export-component-row';
                row.setAttribute('data-export-block-id', blockId);

                var label = document.createElement('span');
                label.className = 'export-component-label';
                label.textContent = '#' + blockId + '  ' + sourceCode.substring(0, 50) + (sourceCode.length > 50 ? '...' : '');

                var status = document.createElement('span');
                status.className = 'export-component-status ' + (isRendered ? 'rendered' : 'not-rendered');
                status.textContent = isRendered ? 'Rendered' : 'Not rendered';

                var toggle = document.createElement('div');
                toggle.className = 'export-mode-toggle';
                ['Source', 'Rendered', 'Both'].forEach(function(mode) {
                    var btn = document.createElement('button');
                    btn.className = 'export-mode-btn';
                    btn.textContent = mode;
                    btn.setAttribute('data-mode', mode.toLowerCase());
                    if ((mode === 'Rendered' || mode === 'Both') && !isRendered) {
                        btn.classList.add('disabled');
                    }
                    // Default: 'both' if rendered, 'source' if not
                    if (isRendered && mode === 'Both') btn.classList.add('active');
                    if (!isRendered && mode === 'Source') btn.classList.add('active');
                    btn.onclick = function() {
                        if (btn.classList.contains('disabled')) return;
                        toggle.querySelectorAll('.export-mode-btn').forEach(function(b) { b.classList.remove('active'); });
                        btn.classList.add('active');
                    };
                    toggle.appendChild(btn);
                });

                row.appendChild(label);
                row.appendChild(status);
                row.appendChild(toggle);
                list.appendChild(row);
            });
            document.getElementById('export-html-overlay').classList.add('active');
        }

        function closeExportHtmlModal() {
            document.getElementById('export-html-overlay').classList.remove('active');
        }

        function confirmExportHtml() {
            var selections = {};
            var rows = document.querySelectorAll('.export-component-row');
            rows.forEach(function(row) {
                var blockId = row.getAttribute('data-export-block-id');
                var activeBtn = row.querySelector('.export-mode-btn.active');
                var mode = activeBtn ? activeBtn.getAttribute('data-mode') : 'source';
                var entry = { mode: mode };
                if (mode === 'rendered' || mode === 'both') {
                    var container = document.querySelector('.svelte-container[data-block-id="' + blockId + '"]');
                    if (container) {
                        var iframe = container.querySelector('iframe.svelte-preview-frame');
                        if (iframe && iframe.srcdoc) {
                            entry.renderedHtml = iframe.srcdoc;
                        }
                    }
                }
                selections[blockId] = entry;
            });
            closeExportHtmlModal();
            vscode.postMessage({ type: 'exportToHtml', svelteSelections: selections, mermaidSvgs: renderedMermaidSvgs() });
        }

        function compileUnrenderedForExport() {
            var blocks = window._zefCodeBlocks || {};
            var rows = document.querySelectorAll('.export-component-row');
            rows.forEach(function(row) {
                var blockId = row.getAttribute('data-export-block-id');
                var status = row.querySelector('.export-component-status');
                if (status && status.classList.contains('not-rendered') && blocks[blockId]) {
                    vscode.postMessage({
                        type: 'runCode',
                        code: blocks[blockId],
                        blockId: parseInt(blockId),
                        language: 'svelte'
                    });
                }
            });
        }

        function openSettingsDrawer() {
            document.getElementById('drawer-overlay').classList.add('active');
            document.getElementById('drawer-panel').classList.add('active');
        }
        
        function closeSettingsDrawer() {
            document.getElementById('drawer-overlay').classList.remove('active');
            document.getElementById('drawer-panel').classList.remove('active');
        }
        
        function toggleSection(section) {
            var content = document.getElementById(section + '-content');
            var icon = document.getElementById(section + '-icon');
            var header = document.getElementById(section + '-header');
            
            if (content.style.display === 'none') {
                content.style.display = 'block';
                icon.textContent = '−';
                header.classList.add('expanded');
            } else {
                content.style.display = 'none';
                icon.textContent = '+';
                header.classList.remove('expanded');
            }
        }
        
        // Settings change handler with debounce
        var settingDebounceTimer = null;
        function updateSetting(settingPath, value) {
            clearTimeout(settingDebounceTimer);
            settingDebounceTimer = setTimeout(function() {
                vscode.postMessage({
                    type: 'updateSetting',
                    setting: settingPath,
                    value: value
                });
            }, 300);
        }
        
        // Initialize settings checkbox handlers
        document.getElementById('svelte-persist').addEventListener('change', function(e) {
            updateSetting('svelte.persist_output', e.target.checked);
        });
        
        document.getElementById('python-persist-output').addEventListener('change', function(e) {
            updateSetting('python.persist_output', e.target.checked);
        });
        
        document.getElementById('python-persist-side-effects').addEventListener('change', function(e) {
            updateSetting('python.persist_side_effects', e.target.checked);
        });
        
        document.getElementById('rust-persist-output').addEventListener('change', function(e) {
            updateSetting('rust.persist_output', e.target.checked);
        });
        
        document.getElementById('rust-persist-side-effects').addEventListener('change', function(e) {
            updateSetting('rust.persist_side_effects', e.target.checked);
        });
        
        // Close modal when clicking overlay background
        document.getElementById('html-modal').addEventListener('click', function(e) {
            if (e.target === this) {
                closeHtmlModal();
            }
        });
        
        // Buttons in the document part of the page name their action, since inline handlers are not allowed there.
        document.addEventListener('click', function(event) {
            var button = event.target.closest('[data-action]');
            if (!button) return;
            if (button.dataset.action === 'copy-image') copyImage(button, button.parentElement.querySelector('img').src);
            if (button.dataset.action === 'copy-code') copyCodeBlock(button);
            if (button.dataset.action === 'copy-entity') copyEntityDescriptor(button);
        });

        // Copy image to clipboard function
        async function copyImage(button, src) {
            try {
                // Fetch the image
                const response = await fetch(src);
                const blob = await response.blob();
                
                // Try to copy as PNG
                if (blob.type.startsWith('image/')) {
                    // Convert to PNG if needed
                    const img = new Image();
                    img.crossOrigin = 'anonymous';
                    
                    await new Promise((resolve, reject) => {
                        img.onload = resolve;
                        img.onerror = reject;
                        img.src = src;
                    });
                    
                    // Draw to canvas and get PNG blob
                    const canvas = document.createElement('canvas');
                    canvas.width = img.width;
                    canvas.height = img.height;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0);
                    
                    const pngBlob = await new Promise(resolve => 
                        canvas.toBlob(resolve, 'image/png')
                    );
                    
                    // Write to clipboard
                    await navigator.clipboard.write([
                        new ClipboardItem({ 'image/png': pngBlob })
                    ]);
                    
                    // Show success state (checkmark icon)
                    button.classList.add('copied');
                    button.innerHTML = '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>';
                    
                    setTimeout(() => {
                        button.classList.remove('copied');
                        // Restore to document copy icon
                        button.innerHTML = '<svg viewBox="0 0 24 24"><rect x="8" y="6" width="12" height="15" rx="1.5" ry="1.5"></rect><path d="M4 18V5a1.5 1.5 0 0 1 1.5-1.5h9"></path></svg>';
                    }, 1500);
                }
            } catch (err) {
                console.error('Failed to copy image:', err);
                // Fallback: show error briefly
                button.style.background = 'rgba(239, 68, 68, 0.8)';
                setTimeout(() => {
                    button.style.background = '';
                }, 1000);
            }
        }

        // Copy figure image to clipboard (for matplotlib figures in output area)
        async function copyFigure(button) {
            var img = button.closest('.figure-wrapper').querySelector('img');
            if (img) {
                await copyImage(button, img.src);
            }
        }

        function toggleSideEffects(el) {
            var section = el.closest('.side-effects-section');
            if (!section) return;
            var body = section.querySelector('.side-effects-body');
            if (!body) return;
            
            if (section.classList.contains('collapsed')) {
                // Expanding: measure actual height, set it, then clear
                body.style.maxHeight = body.scrollHeight + 'px';
                body.style.opacity = '1';
                section.classList.remove('collapsed');
                body.addEventListener('transitionend', function handler() {
                    body.style.maxHeight = '';
                    body.removeEventListener('transitionend', handler);
                });
            } else {
                // Collapsing: set current height first, then trigger transition to 0
                body.style.maxHeight = body.scrollHeight + 'px';
                body.offsetHeight; // force reflow
                body.style.maxHeight = '0';
                body.style.opacity = '0';
                section.classList.add('collapsed');
            }
        }

        function expandFigure(button) {
            var img = button.closest('.figure-wrapper').querySelector('img');
            if (!img) return;
            var overlay = document.createElement('div');
            overlay.className = 'figure-modal-overlay';
            var closeBtn = document.createElement('button');
            closeBtn.className = 'figure-modal-close';
            closeBtn.innerHTML = '&times;';
            var content = document.createElement('div');
            content.className = 'figure-modal-content';
            var modalImg = document.createElement('img');
            modalImg.src = img.src;
            content.appendChild(modalImg);
            overlay.appendChild(closeBtn);
            overlay.appendChild(content);
            function closeModal() {
                overlay.classList.remove('active');
                setTimeout(function() { overlay.remove(); }, 300);
            }
            overlay.addEventListener('click', function(e) {
                if (e.target === overlay || e.target === closeBtn) closeModal();
            });
            closeBtn.addEventListener('click', closeModal);
            document.addEventListener('keydown', function handler(e) {
                if (e.key === 'Escape') {
                    closeModal();
                    document.removeEventListener('keydown', handler);
                }
            });
            document.body.appendChild(overlay);
            requestAnimationFrame(function() { overlay.classList.add('active'); });
        }

        // Switch between Image and Data View tabs on figures
        function switchFigureTab(tab, panelName) {
            var tabbed = tab.closest('.figure-tabbed');
            if (!tabbed) return;
            tabbed.querySelectorAll('.figure-tab').forEach(function(t) {
                t.classList.remove('active');
            });
            tab.classList.add('active');
            tabbed.querySelectorAll('.figure-panel').forEach(function(p) {
                p.classList.remove('active');
            });
            var target = tabbed.querySelector('.figure-panel[data-panel="' + panelName + '"]');
            if (target) target.classList.add('active');
        }

        // Parse side effects text into individual ET.* entries
        function parseSideEffectEntries(text) {
            var entries = [];
            var idx = text.indexOf('ET.');
            while (idx !== -1) {
                var parenStart = text.indexOf('(', idx);
                if (parenStart === -1) break;
                var depth = 0;
                var j = parenStart;
                for (; j < text.length; j++) {
                    if (text.charAt(j) === '(') depth++;
                    else if (text.charAt(j) === ')') { depth--; if (depth === 0) break; }
                }
                entries.push(text.substring(idx, j + 1));
                idx = text.indexOf('ET.', j + 1);
            }
            return entries;
        }

        // Copy code block text to clipboard
        async function copyCodeBlock(button) {
            try {
                var content = button.closest('.code-block-content') || button.closest('.code-block-output-area');
                if (!content) {
                    var container = button.closest('.code-block-container');
                    content = container ? container.querySelector('.code-block-content') : null;
                }
                if (!content) return;

                var text = '';
                var container = button.closest('.svelte-container');
                var codeEl = container
                    ? container.querySelector('.svelte-source-code pre code')
                    : content.querySelector('pre code');
                var outputVal = content.querySelector('.output-value');
                var sideEffectsVal = content.querySelector('[id^="side-effects-value-"]');
                if (codeEl) {
                    text = codeEl.textContent || '';
                } else if (outputVal) {
                    text = outputVal.textContent || '';
                } else if (sideEffectsVal) {
                    text = sideEffectsVal.textContent || '';
                }
                await navigator.clipboard.writeText(text);
                button.classList.add('copied');
                button.innerHTML = '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>';
                setTimeout(function() {
                    button.classList.remove('copied');
                    button.innerHTML = '<svg viewBox="0 0 24 24"><rect x="8" y="6" width="12" height="15" rx="1.5" ry="1.5"></rect><path d="M4 18V5a1.5 1.5 0 0 1 1.5-1.5h9"></path></svg>';
                }, 1500);
            } catch (err) {
                console.error('Failed to copy code:', err);
                button.style.background = 'rgba(239, 68, 68, 0.8)';
                setTimeout(function() {
                    button.style.background = '';
                }, 1000);
            }
        }

        // Export mermaid diagram as SVG file
        function exportMermaidAsSvg(container) {
            try {
                // Find the SVG element inside the mermaid container
                var svgElement = container.querySelector('.mermaid svg');
                if (!svgElement) {
                    console.error('No SVG found in mermaid diagram');
                    return;
                }
                
                // Clone the SVG to avoid modifying the original
                var svgClone = svgElement.cloneNode(true);
                
                // Add XML namespace if not present
                if (!svgClone.getAttribute('xmlns')) {
                    svgClone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
                }
                
                // Add Mermaid's internal styles for proper standalone rendering
                var styleElement = document.createElement('style');
                styleElement.textContent = \`
                    .node rect, .node circle, .node ellipse, .node polygon, .node path { fill: #1f2937; stroke: #4b5563; stroke-width: 1px; }
                    .node .label { color: #e5e7eb; }
                    .node text { fill: #e5e7eb; }
                    .edgeLabel { background-color: #1f2937; }
                    .edgeLabel text { fill: #e5e7eb; }
                    .edgePath .path { stroke: #6b7280; }
                    .arrowheadPath { fill: #6b7280; }
                    .cluster rect { fill: #111827; stroke: #374151; }
                    .cluster text { fill: #9ca3af; }
                    .label { color: #e5e7eb; }
                    text { fill: #e5e7eb; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
                \`;
                svgClone.insertBefore(styleElement, svgClone.firstChild);
                
                // Serialize to string
                var serializer = new XMLSerializer();
                var svgString = serializer.serializeToString(svgClone);
                
                // Add XML declaration
                svgString = '<?xml version="1.0" encoding="UTF-8"?>\\n' + svgString;
                
                // Send to VS Code extension to save via file dialog
                vscode.postMessage({
                    type: 'exportMermaidSvg',
                    svgContent: svgString
                });
            } catch (err) {
                console.error('Failed to export SVG:', err);
            }
        }

        // Excalidraw rendering helpers
        function parseExcalidrawData(raw) {
            try {
                var data = JSON.parse(raw);
                if (!data) return null;
                // Standard Excalidraw file format
                if (data.type === 'excalidraw' && data.elements) {
                    return data;
                }
                // Allow raw scenes with elements/appState/files
                if (data.elements) {
                    return {
                        type: 'excalidraw',
                        version: data.version || 2,
                        source: data.source || 'zef',
                        elements: data.elements,
                        appState: data.appState || {},
                        files: data.files || {}
                    };
                }
                return null;
            } catch (err) {
                return null;
            }
        }

        function escapeAttribute(value) {
            return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        }

        // The drawing comes from the document, and its values are written into SVG.
        function plainExcalidrawElement(el) {
            function number(value) { return Number.isFinite(Number(value)) ? Number(value) : 0; }
            return {
                type: el.type,
                x: number(el.x), y: number(el.y), width: number(el.width), height: number(el.height),
                points: Array.isArray(el.points) ? el.points.map(function(pt) { return [number(pt[0]), number(pt[1])]; }) : [],
                strokeColor: escapeAttribute(el.strokeColor || '#ffffff'),
                backgroundColor: escapeAttribute(el.backgroundColor || 'transparent'),
                strokeWidth: number(el.strokeWidth),
                opacity: el.opacity != null ? number(el.opacity) : 100,
                fontSize: number(el.fontSize),
                roundness: el.roundness,
                text: escapeAttribute(el.text || '')
            };
        }

        function renderExcalidrawSvg(elements, bgColor) {
            // Calculate bounds of all elements
            var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            var visibleElements = elements.filter(function(el) { return !el.isDeleted; }).map(plainExcalidrawElement);
            bgColor = escapeAttribute(bgColor || '#121212');
            
            if (visibleElements.length === 0) {
                // Empty scene placeholder
                return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200" width="100%" height="auto">' +
                    '<rect width="400" height="200" fill="' + bgColor + '"/>' +
                    '<text x="200" y="90" text-anchor="middle" fill="#6c6c8a" font-family="system-ui, sans-serif" font-size="16">Empty Excalidraw Canvas</text>' +
                    '<text x="200" y="115" text-anchor="middle" fill="#4a4a5a" font-family="system-ui, sans-serif" font-size="12">Add elements to your drawing</text>' +
                    '</svg>';
            }

            visibleElements.forEach(function(el) {
                var x = el.x;
                var y = el.y;
                var w = el.width;
                var h = el.height;
                minX = Math.min(minX, x);
                minY = Math.min(minY, y);
                maxX = Math.max(maxX, x + w);
                maxY = Math.max(maxY, y + h);
                // Handle points for line/arrow/freedraw
                el.points.forEach(function(pt) {
                    minX = Math.min(minX, x + pt[0]);
                    minY = Math.min(minY, y + pt[1]);
                    maxX = Math.max(maxX, x + pt[0]);
                    maxY = Math.max(maxY, y + pt[1]);
                });
            });

            var padding = 20;
            var width = Math.max(100, maxX - minX + padding * 2);
            var height = Math.max(60, maxY - minY + padding * 2);
            var offsetX = -minX + padding;
            var offsetY = -minY + padding;

            var svgParts = [];
            svgParts.push('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + width + ' ' + height + '" width="100%" height="auto">');
            svgParts.push('<rect width="' + width + '" height="' + height + '" fill="' + bgColor + '"/>');

            visibleElements.forEach(function(el) {
                var x = el.x + offsetX;
                var y = el.y + offsetY;
                var w = el.width;
                var h = el.height;
                var stroke = el.strokeColor;
                var fill = el.backgroundColor;
                var sw = el.strokeWidth || 1;
                var opacity = el.opacity / 100;

                if (el.type === 'rectangle') {
                    var rx = el.roundness ? Math.min(w, h) * 0.1 : 0;
                    svgParts.push('<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="' + rx + '" stroke="' + stroke + '" stroke-width="' + sw + '" fill="' + fill + '" opacity="' + opacity + '"/>');
                } else if (el.type === 'ellipse') {
                    var cx = x + w / 2;
                    var cy = y + h / 2;
                    svgParts.push('<ellipse cx="' + cx + '" cy="' + cy + '" rx="' + (w / 2) + '" ry="' + (h / 2) + '" stroke="' + stroke + '" stroke-width="' + sw + '" fill="' + fill + '" opacity="' + opacity + '"/>');
                } else if (el.type === 'diamond') {
                    var pts = [
                        (x + w / 2) + ',' + y,
                        (x + w) + ',' + (y + h / 2),
                        (x + w / 2) + ',' + (y + h),
                        x + ',' + (y + h / 2)
                    ].join(' ');
                    svgParts.push('<polygon points="' + pts + '" stroke="' + stroke + '" stroke-width="' + sw + '" fill="' + fill + '" opacity="' + opacity + '"/>');
                } else if (el.type === 'line' || el.type === 'arrow' || el.type === 'freedraw') {
                    if (el.points.length > 1) {
                        var pathD = 'M ' + (x + el.points[0][0]) + ' ' + (y + el.points[0][1]);
                        for (var i = 1; i < el.points.length; i++) {
                            pathD += ' L ' + (x + el.points[i][0]) + ' ' + (y + el.points[i][1]);
                        }
                        var markerEnd = el.type === 'arrow' ? ' marker-end="url(#arrowhead)"' : '';
                        svgParts.push('<path d="' + pathD + '" stroke="' + stroke + '" stroke-width="' + sw + '" fill="none" opacity="' + opacity + '"' + markerEnd + '/>');
                    }
                } else if (el.type === 'text') {
                    var fontSize = el.fontSize || 16;
                    svgParts.push('<text x="' + x + '" y="' + (y + fontSize) + '" fill="' + stroke + '" font-size="' + fontSize + '" font-family="system-ui, sans-serif" opacity="' + opacity + '">' + el.text + '</text>');
                }
            });

            // Add arrowhead marker definition if needed
            var hasArrows = visibleElements.some(function(el) { return el.type === 'arrow'; });
            if (hasArrows) {
                svgParts.splice(1, 0, '<defs><marker id="arrowhead" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto"><polygon points="0 0, 10 3.5, 0 7" fill="#ffffff"/></marker></defs>');
            }

            svgParts.push('</svg>');
            return svgParts.join('');
        }

        function renderExcalidraw(target, raw, widthMode) {
            console.log('[Excalidraw] renderExcalidraw called with target:', target, 'raw length:', (raw || '').length, 'widthMode:', widthMode);
            try {
                var trimmedRaw = (raw || '').trim();
                var data;
                
                if (!trimmedRaw) {
                    // Empty scene - show nice placeholder
                    console.log('[Excalidraw] Empty scene, rendering placeholder');
                    target.innerHTML = renderExcalidrawSvg([], '#121212');
                    return;
                }

                data = parseExcalidrawData(trimmedRaw);
                console.log('[Excalidraw] Parsed data:', data);
                if (!data) {
                    target.innerHTML = '<div style="color: var(--text-dim); font-style: italic; padding: 20px;">Invalid Excalidraw JSON</div>';
                    return;
                }

                var bgColor = (data.appState && data.appState.viewBackgroundColor) || '#121212';
                var svgHtml = renderExcalidrawSvg(data.elements || [], bgColor);
                target.replaceChildren(inertNodes(svgHtml));
            } catch (err) {
                console.error('Failed to render Excalidraw:', err);
                target.innerHTML = '<div style="color: var(--text-dim); font-style: italic; padding: 20px;">Failed to render Excalidraw: ' + escapeAttribute(err.message) + '</div>';
            }
        }

        (function() {
            // Existing outputs, side effects, and rendered HTML loaded from file
            var existingOutputs = ${outputsJson};
            var existingSideEffects = ${sideEffectsJson};
            var existingRenderedHtml = ${renderedHtmlJson};
            var existingFigures = ${figuresJson};
            var existingFigureData = ${figureDataJson};
            
            // Add language data attributes to pre elements
            document.querySelectorAll('pre code').forEach(function(block) {
                var classes = block.className.split(' ');
                for (var i = 0; i < classes.length; i++) {
                    if (classes[i].indexOf('language-') === 0) {
                        var lang = classes[i].replace('language-', '');
                        block.parentElement.setAttribute('data-lang', lang);
                        break;
                    }
                }
            });

            // Python keywords
            var pyKw = ['def', 'class', 'return', 'if', 'else', 'elif', 'for', 'while', 
                        'import', 'from', 'as', 'try', 'except', 'finally', 'with', 
                        'in', 'not', 'and', 'or', 'is', 'None', 'True', 'False', 
                        'lambda', 'yield', 'raise', 'pass', 'break', 'continue', 
                        'async', 'await', 'self'];
            
            // Rust keywords
            var rsKw = ['fn', 'let', 'mut', 'const', 'static', 'if', 'else', 'match',
                        'for', 'while', 'loop', 'break', 'continue', 'return',
                        'struct', 'enum', 'impl', 'trait', 'pub', 'mod', 'use',
                        'crate', 'self', 'super', 'as', 'where', 'unsafe',
                        'async', 'await', 'move', 'ref', 'type', 'dyn', 'extern', 'in'];
            
            // Rust types
            var rsTypes = ['i8', 'i16', 'i32', 'i64', 'i128', 'isize',
                           'u8', 'u16', 'u32', 'u64', 'u128', 'usize',
                           'f32', 'f64', 'bool', 'char', 'str', 'String',
                           'Vec', 'Option', 'Result', 'Box', 'Rc', 'Arc',
                           'Self', 'Some', 'None', 'Ok', 'Err'];
            
            // JS keywords
            var jsKw = ['const', 'let', 'var', 'function', 'return', 'if', 'else',
                        'for', 'while', 'class', 'extends', 'import', 'export',
                        'from', 'as', 'new', 'this', 'try', 'catch', 'finally',
                        'throw', 'async', 'await', 'typeof', 'instanceof', 'in',
                        'of', 'default', 'switch', 'case', 'break', 'continue',
                        'interface', 'implements', 'type', 'enum', 'namespace',
                        'declare', 'abstract', 'public', 'private', 'protected',
                        'readonly', 'static', 'keyof', 'infer', 'satisfies'];

            // JSON keywords
            var jsonKw = ['true', 'false', 'null'];

            function escapeHtml(text) {
                return text.replace(/&/g, '&amp;')
                           .replace(/</g, '&lt;')
                           .replace(/>/g, '&gt;');
            }

            function createResizeHandle(iframe) {
                var handle = document.createElement('div');
                handle.className = 'preview-resize-handle';
                var startY, startHeight;
                handle.addEventListener('mousedown', function(e) {
                    e.preventDefault();
                    startY = e.clientY;
                    startHeight = iframe.offsetHeight;
                    handle.classList.add('dragging');
                    // Overlay to prevent iframe from stealing mouse events
                    var overlay = document.createElement('div');
                    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999;cursor:ns-resize;';
                    document.body.appendChild(overlay);
                    function onMouseMove(e) {
                        var newHeight = Math.max(100, startHeight + (e.clientY - startY));
                        iframe.style.height = newHeight + 'px';
                    }
                    function onMouseUp() {
                        handle.classList.remove('dragging');
                        document.removeEventListener('mousemove', onMouseMove);
                        document.removeEventListener('mouseup', onMouseUp);
                        document.body.removeChild(overlay);
                    }
                    document.addEventListener('mousemove', onMouseMove);
                    document.addEventListener('mouseup', onMouseUp);
                });
                return handle;
            }

            // Attach left and right drag handles to resize the width of a container
            // The container breaks out of the normal flow using centered positioning
            function addWidthResizeHandle(container) {
                container.classList.add('width-resizable');

                function makeHandle(side) {
                    var handle = document.createElement('div');
                    handle.className = side === 'left' ? 'preview-resize-handle-left' : 'preview-resize-handle-right';
                    // For a centered container, dragging right edge outward = positive delta,
                    // dragging left edge outward = negative delta. Both widen by delta * 2.
                    var sign = side === 'left' ? -1 : 1;
                    var startX, startWidth;
                    handle.addEventListener('mousedown', function(e) {
                        e.preventDefault();
                        startX = e.clientX;
                        startWidth = container.getBoundingClientRect().width;
                        handle.classList.add('dragging');
                        var overlay = document.createElement('div');
                        overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999;cursor:ew-resize;';
                        document.body.appendChild(overlay);
                        function onMouseMove(e) {
                            var delta = (e.clientX - startX) * sign;
                            var newWidth = Math.max(200, startWidth + delta * 2);
                            var maxW = window.innerWidth - 32;
                            if (newWidth > maxW) newWidth = maxW;
                            var widthStr = newWidth + 'px';
                            container.style.width = widthStr;
                            container.style.minWidth = widthStr;
                            container.style.maxWidth = widthStr;
                            container.style.position = 'relative';
                            container.style.left = '50%';
                            container.style.transform = 'translateX(-50%)';
                            container.setAttribute('data-dragged-width', widthStr);
                        }
                        function onMouseUp() {
                            handle.classList.remove('dragging');
                            document.removeEventListener('mousemove', onMouseMove);
                            document.removeEventListener('mouseup', onMouseUp);
                            document.body.removeChild(overlay);
                        }
                        document.addEventListener('mousemove', onMouseMove);
                        document.addEventListener('mouseup', onMouseUp);
                    });
                    container.appendChild(handle);
                }

                makeHandle('left');
                makeHandle('right');
            }

            function highlightWebCode(code, initialDepth) {
                var webTypes = ['string', 'number', 'boolean', 'bigint', 'symbol', 'object', 'unknown', 'any', 'never', 'void', 'undefined'];
                var webLiterals = ['true', 'false', 'null', 'undefined'];
                var result = '';
                var depth = initialDepth || 0;
                var expectFunctionName = false;
                var expectTypeName = false;
                var i = 0;

                while (i < code.length) {
                    var ch = code[i];

                    if (ch === '/' && code[i + 1] === '/') {
                        var lineEnd = code.indexOf('\\n', i);
                        if (lineEnd < 0) lineEnd = code.length;
                        result += '<span class="web-comment">' + escapeHtml(code.slice(i, lineEnd)) + '</span>';
                        i = lineEnd;
                        continue;
                    }

                    if (ch === '/' && code[i + 1] === '*') {
                        var commentEnd = code.indexOf('*/', i + 2);
                        if (commentEnd < 0) commentEnd = code.length - 2;
                        commentEnd += 2;
                        result += '<span class="web-comment">' + escapeHtml(code.slice(i, commentEnd)) + '</span>';
                        i = commentEnd;
                        continue;
                    }

                    if (ch === '"' || ch === "'" || ch.charCodeAt(0) === 96) {
                        var quote = ch;
                        var stringStart = i;
                        i++;
                        while (i < code.length) {
                            if (code[i] === '\\\\' && i + 1 < code.length) {
                                i += 2;
                            } else if (code[i] === quote) {
                                i++;
                                break;
                            } else {
                                i++;
                            }
                        }
                        result += '<span class="web-string">' + escapeHtml(code.slice(stringStart, i)) + '</span>';
                        continue;
                    }

                    if (ch === '@' && /[A-Za-z_$]/.test(code[i + 1] || '')) {
                        var decoratorStart = i;
                        i += 2;
                        while (i < code.length && /[A-Za-z0-9_$.]/.test(code[i])) i++;
                        result += '<span class="web-decorator">' + escapeHtml(code.slice(decoratorStart, i)) + '</span>';
                        continue;
                    }

                    var remaining = code.slice(i);
                    var numberMatch = remaining.match(/^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\\d[\\d_]*(?:\\.[\\d_]*)?|\\.\\d[\\d_]*)(?:[eE][+-]?[\\d_]+)?n?)/);
                    if (numberMatch) {
                        result += '<span class="web-number">' + numberMatch[0] + '</span>';
                        i += numberMatch[0].length;
                        continue;
                    }

                    if (/[A-Za-z_$]/.test(ch)) {
                        var identifierStart = i;
                        i++;
                        while (i < code.length && /[A-Za-z0-9_$]/.test(code[i])) i++;
                        var identifier = code.slice(identifierStart, i);
                        var lookAhead = i;
                        while (lookAhead < code.length && /\\s/.test(code[lookAhead])) lookAhead++;
                        var className = '';

                        if (expectFunctionName) {
                            className = 'web-function';
                            expectFunctionName = false;
                        } else if (expectTypeName) {
                            className = 'web-type';
                            expectTypeName = false;
                        } else if (webLiterals.indexOf(identifier) >= 0) {
                            className = 'web-literal';
                        } else if (jsKw.indexOf(identifier) >= 0) {
                            className = 'web-keyword';
                            if (identifier === 'function') expectFunctionName = true;
                            if (identifier === 'class' || identifier === 'interface' || identifier === 'type' || identifier === 'enum' || identifier === 'namespace') expectTypeName = true;
                        } else if (webTypes.indexOf(identifier) >= 0 || /^[A-Z]/.test(identifier)) {
                            className = 'web-type';
                        } else if (code[lookAhead] === '(') {
                            className = 'web-function';
                        }

                        result += className
                            ? '<span class="' + className + '">' + identifier + '</span>'
                            : identifier;
                        continue;
                    }

                    if ('()[]{}'.indexOf(ch) >= 0) {
                        if (ch === '(' || ch === '[' || ch === '{') {
                            result += '<span class="web-bracket-' + (depth % 4) + '">' + ch + '</span>';
                            depth++;
                        } else {
                            depth = Math.max(0, depth - 1);
                            result += '<span class="web-bracket-' + (depth % 4) + '">' + ch + '</span>';
                        }
                        i++;
                        continue;
                    }

                    if ((ch === '=' && code[i + 1] === '>') ||
                        (ch === '?' && code[i + 1] === '?') ||
                        (ch === '?' && code[i + 1] === '.')) {
                        result += '<span class="web-operator">' + ch + code[i + 1] + '</span>';
                        i += 2;
                        continue;
                    }

                    result += escapeHtml(ch);
                    i++;
                }

                return result;
            }

            function highlightPython(code) {
                var pythonTypes = ['str', 'int', 'float', 'bool', 'bytes', 'list', 'dict', 'tuple', 'set', 'frozenset', 'object', 'type'];
                var pythonBuiltins = ['print', 'len', 'range', 'enumerate', 'zip', 'map', 'filter', 'sum', 'min', 'max', 'abs', 'all', 'any', 'sorted', 'reversed', 'open', 'input', 'isinstance', 'issubclass', 'repr'];
                var pythonLiterals = ['True', 'False', 'None'];
                var lines = code.split('\\n');

                return lines.map(function(line) {
                    var result = '';
                    var i = 0;
                    var expectFunctionName = false;

                    while (i < line.length) {
                        var ch = line[i];

                        if (ch === '#') {
                            result += '<span class="python-comment">' + escapeHtml(line.slice(i)) + '</span>';
                            break;
                        }

                        if (ch === '"' || ch === "'") {
                            var quote = ch;
                            var start = i;
                            i++;
                            while (i < line.length) {
                                if (line[i] === '\\\\' && i + 1 < line.length) {
                                    i += 2;
                                } else if (line[i] === quote) {
                                    i++;
                                    break;
                                } else {
                                    i++;
                                }
                            }
                            result += '<span class="python-string">' + escapeHtml(line.slice(start, i)) + '</span>';
                            continue;
                        }

                        if (ch === '@' && /[A-Za-z_]/.test(line[i + 1] || '')) {
                            var decoratorStart = i;
                            i += 2;
                            while (i < line.length && /[A-Za-z0-9_.]/.test(line[i])) i++;
                            result += '<span class="python-decorator">' + escapeHtml(line.slice(decoratorStart, i)) + '</span>';
                            continue;
                        }

                        var remaining = line.slice(i);
                        var numberMatch = remaining.match(/^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?)/);
                        if (numberMatch) {
                            result += '<span class="python-number">' + numberMatch[0] + '</span>';
                            i += numberMatch[0].length;
                            continue;
                        }

                        if (/[A-Za-z_]/.test(ch)) {
                            var identifierStart = i;
                            i++;
                            while (i < line.length && /[A-Za-z0-9_]/.test(line[i])) i++;
                            var identifier = line.slice(identifierStart, i);
                            var lookAhead = i;
                            while (lookAhead < line.length && /\\s/.test(line[lookAhead])) lookAhead++;
                            var className = '';

                            if (expectFunctionName) {
                                className = 'python-function';
                                expectFunctionName = false;
                            } else if (pythonLiterals.indexOf(identifier) >= 0) {
                                className = 'python-literal';
                            } else if (pyKw.indexOf(identifier) >= 0) {
                                className = 'python-keyword';
                                if (identifier === 'def') expectFunctionName = true;
                            } else if (pythonTypes.indexOf(identifier) >= 0) {
                                className = 'python-type';
                            } else if (pythonBuiltins.indexOf(identifier) >= 0) {
                                className = 'python-builtin';
                            } else if (line[lookAhead] === '(') {
                                className = 'python-function';
                            }

                            result += className
                                ? '<span class="' + className + '">' + identifier + '</span>'
                                : identifier;
                            continue;
                        }

                        if ('()[]{}'.indexOf(ch) >= 0) {
                            result += '<span class="python-bracket">' + ch + '</span>';
                            i++;
                            continue;
                        }

                        result += escapeHtml(ch);
                        i++;
                    }

                    return result;
                }).join('\\n');
            }

            function highlightRust(code) {
                var rustLiterals = ['true', 'false'];
                var result = '';
                var depth = 0;
                var expectFunctionName = false;
                var i = 0;

                while (i < code.length) {
                    var ch = code[i];

                    if (ch === '/' && code[i + 1] === '/') {
                        var lineEnd = code.indexOf('\\n', i);
                        if (lineEnd < 0) lineEnd = code.length;
                        result += '<span class="rust-comment">' + escapeHtml(code.slice(i, lineEnd)) + '</span>';
                        i = lineEnd;
                        continue;
                    }

                    if (ch === '/' && code[i + 1] === '*') {
                        var commentEnd = code.indexOf('*/', i + 2);
                        if (commentEnd < 0) commentEnd = code.length - 2;
                        commentEnd += 2;
                        result += '<span class="rust-comment">' + escapeHtml(code.slice(i, commentEnd)) + '</span>';
                        i = commentEnd;
                        continue;
                    }

                    var isCharLiteral = ch === "'" && (
                        (code[i + 1] === '\\\\' && code[i + 3] === "'") ||
                        code[i + 2] === "'"
                    );
                    if (ch === '"' || isCharLiteral) {
                        var quote = ch;
                        var stringStart = i;
                        i++;
                        while (i < code.length) {
                            if (code[i] === '\\\\' && i + 1 < code.length) {
                                i += 2;
                            } else if (code[i] === quote) {
                                i++;
                                break;
                            } else {
                                i++;
                            }
                        }
                        result += '<span class="rust-string">' + escapeHtml(code.slice(stringStart, i)) + '</span>';
                        continue;
                    }

                    var remaining = code.slice(i);
                    var numberMatch = remaining.match(/^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\\d[\\d_]*(?:\\.[\\d_]*)?|\\.\\d[\\d_]*)(?:[eE][+-]?[\\d_]+)?)(?:[iu](?:8|16|32|64|128|size)|f(?:32|64))?/);
                    if (numberMatch) {
                        result += '<span class="rust-number">' + numberMatch[0] + '</span>';
                        i += numberMatch[0].length;
                        continue;
                    }

                    if (/[A-Za-z_]/.test(ch)) {
                        var identifierStart = i;
                        i++;
                        while (i < code.length && /[A-Za-z0-9_]/.test(code[i])) i++;
                        var identifier = code.slice(identifierStart, i);
                        var lookAhead = i;
                        while (lookAhead < code.length && /\\s/.test(code[lookAhead])) lookAhead++;
                        var className = '';

                        if (expectFunctionName) {
                            className = 'rust-function';
                            expectFunctionName = false;
                        } else if (identifier === 'fn') {
                            className = 'rust-declaration-keyword';
                            expectFunctionName = true;
                        } else if (rustLiterals.indexOf(identifier) >= 0) {
                            className = 'rust-literal';
                        } else if (rsKw.indexOf(identifier) >= 0) {
                            className = 'rust-keyword';
                        } else if (rsTypes.indexOf(identifier) >= 0 || /^[A-Z]/.test(identifier)) {
                            className = 'rust-type';
                        } else if (code[lookAhead] === '(' || code[lookAhead] === '!') {
                            className = 'rust-function';
                        }

                        var suffix = '';
                        if (code[lookAhead] === '!' && lookAhead === i) {
                            suffix = '!';
                            i++;
                        }
                        var renderedIdentifier = identifier + suffix;
                        result += className
                            ? '<span class="' + className + '">' + renderedIdentifier + '</span>'
                            : renderedIdentifier;
                        continue;
                    }

                    if ('()[]{}'.indexOf(ch) >= 0) {
                        if (ch === '(' || ch === '[' || ch === '{') {
                            result += '<span class="rust-bracket-' + (depth % 4) + '">' + ch + '</span>';
                            depth++;
                        } else {
                            depth = Math.max(0, depth - 1);
                            result += '<span class="rust-bracket-' + (depth % 4) + '">' + ch + '</span>';
                        }
                        i++;
                        continue;
                    }

                    if ((ch === '-' && code[i + 1] === '>') || (ch === '=' && code[i + 1] === '>')) {
                        result += '<span class="rust-operator">' + ch + code[i + 1] + '</span>';
                        i += 2;
                        continue;
                    }

                    result += escapeHtml(ch);
                    i++;
                }

                return result;
            }

            function highlightJson(code) {
                var result = '';
                var depth = 0;
                var i = 0;

                while (i < code.length) {
                    var ch = code[i];

                    if (ch === '"') {
                        var start = i;
                        i++;
                        while (i < code.length) {
                            if (code[i] === '\\\\' && i + 1 < code.length) {
                                i += 2;
                            } else if (code[i] === '"') {
                                i++;
                                break;
                            } else {
                                i++;
                            }
                        }
                        var rawString = code.slice(start, i);
                        var lookAhead = i;
                        while (lookAhead < code.length && /\\s/.test(code[lookAhead])) lookAhead++;
                        var stringClass = code[lookAhead] === ':' ? 'json-key' : 'json-string';
                        result += '<span class="' + stringClass + '">' + escapeHtml(rawString) + '</span>';
                        continue;
                    }

                    if (ch === '{' || ch === '[') {
                        result += '<span class="json-bracket-' + (depth % 3) + '">' + ch + '</span>';
                        depth++;
                        i++;
                        continue;
                    }

                    if (ch === '}' || ch === ']') {
                        depth = Math.max(0, depth - 1);
                        result += '<span class="json-bracket-' + (depth % 3) + '">' + ch + '</span>';
                        i++;
                        continue;
                    }

                    if (ch === ':' || ch === ',') {
                        result += '<span class="json-punctuation">' + ch + '</span>';
                        i++;
                        continue;
                    }

                    var remaining = code.slice(i);
                    var numberMatch = remaining.match(/^-?(?:0|[1-9]\\d*)(?:\\.\\d+)?(?:[eE][+-]?\\d+)?/);
                    if (numberMatch) {
                        result += '<span class="json-number">' + numberMatch[0] + '</span>';
                        i += numberMatch[0].length;
                        continue;
                    }

                    var literalMatch = remaining.match(/^(?:true|false|null)\\b/);
                    if (literalMatch) {
                        result += '<span class="json-literal">' + literalMatch[0] + '</span>';
                        i += literalMatch[0].length;
                        continue;
                    }

                    result += escapeHtml(ch);
                    i++;
                }

                return result;
            }

            function highlightCode(code, lang) {
                if (lang === 'python' || lang === 'py') {
                    return highlightPython(code);
                }
                if (lang === 'rust' || lang === 'rs') {
                    return highlightRust(code);
                }
                if (lang === 'javascript' || lang === 'js' || lang === 'typescript' || lang === 'ts') {
                    return highlightWebCode(code);
                }
                if (lang === 'svelte') {
                    return highlightSvelte(code);
                }
                if (lang === 'json') {
                    return highlightJson(code);
                }

                var lines = code.split('\\n');
                var result = [];
                
                for (var i = 0; i < lines.length; i++) {
                    var line = lines[i];
                    var highlighted = '';
                    var j = 0;
                    
                    while (j < line.length) {
                        // Check for comments
                        if (lang === 'python' && line[j] === '#') {
                            highlighted += '<span class="hl-cmt">' + escapeHtml(line.slice(j)) + '</span>';
                            break;
                        }
                        if ((lang === 'rust' || lang === 'javascript' || lang === 'typescript') && 
                            line[j] === '/' && line[j+1] === '/') {
                            highlighted += '<span class="hl-cmt">' + escapeHtml(line.slice(j)) + '</span>';
                            break;
                        }
                        
                        // Check for strings
                        if (line[j] === '"' || line[j] === "'") {
                            var quote = line[j];
                            var str = quote;
                            j++;
                            while (j < line.length && line[j] !== quote) {
                                if (line[j] === '\\\\' && j + 1 < line.length) {
                                    str += line[j] + line[j+1];
                                    j += 2;
                                } else {
                                    str += line[j];
                                    j++;
                                }
                            }
                            if (j < line.length) {
                                str += line[j];
                                j++;
                            }
                            highlighted += '<span class="hl-str">' + escapeHtml(str) + '</span>';
                            continue;
                        }
                        
                        // Check for numbers
                        if (/[0-9]/.test(line[j])) {
                            var num = '';
                            while (j < line.length && /[0-9.]/.test(line[j])) {
                                num += line[j];
                                j++;
                            }
                            highlighted += '<span class="hl-num">' + num + '</span>';
                            continue;
                        }
                        
                        // Check for identifiers/keywords
                        if (/[a-zA-Z_]/.test(line[j])) {
                            var ident = '';
                            while (j < line.length && /[a-zA-Z0-9_]/.test(line[j])) {
                                ident += line[j];
                                j++;
                            }
                            
                            var keywords = [];
                            var types = [];
                            if (lang === 'python') keywords = pyKw;
                            else if (lang === 'rust') { keywords = rsKw; types = rsTypes; }
                            else if (lang === 'javascript' || lang === 'js' || lang === 'typescript' || lang === 'ts') keywords = jsKw;
                            else if (lang === 'json') keywords = jsonKw;
                            
                            // Check if followed by ( for function (lookahead without consuming)
                            var lookAhead = j;
                            while (lookAhead < line.length && line[lookAhead] === ' ') {
                                lookAhead++;
                            }
                            var isFunction = lookAhead < line.length && line[lookAhead] === '(';
                            
                            if (keywords.indexOf(ident) >= 0) {
                                highlighted += '<span class="hl-kw">' + ident + '</span>';
                            } else if (types.indexOf(ident) >= 0) {
                                highlighted += '<span class="hl-ty">' + ident + '</span>';
                            } else if (isFunction) {
                                highlighted += '<span class="hl-fn">' + ident + '</span>';
                            } else {
                                highlighted += ident;
                            }
                            continue;
                        }
                        
                        // Default: just add the character
                        highlighted += escapeHtml(line[j]);
                        j++;
                    }
                    
                    result.push(highlighted);
                }
                
                return result.join('\\n');
            }
            
            function findMarkupExpressionEnd(text, start) {
                var depth = 0;
                var quote = '';
                for (var i = start; i < text.length; i++) {
                    var ch = text[i];
                    if (quote) {
                        if (ch === '\\\\') i++;
                        else if (ch === quote) quote = '';
                        continue;
                    }
                    if (ch === '"' || ch === "'" || ch.charCodeAt(0) === 96) {
                        quote = ch;
                    } else if (ch === '{') {
                        depth++;
                    } else if (ch === '}') {
                        depth--;
                        if (depth === 0) return i;
                    }
                }
                return text.length - 1;
            }

            function findMarkupTagEnd(text, start) {
                var quote = '';
                var expressionDepth = 0;
                for (var i = start + 1; i < text.length; i++) {
                    var ch = text[i];
                    if (quote) {
                        if (ch === '\\\\') i++;
                        else if (ch === quote) quote = '';
                        continue;
                    }
                    if (ch === '"' || ch === "'") quote = ch;
                    else if (ch === '{') expressionDepth++;
                    else if (ch === '}') expressionDepth = Math.max(0, expressionDepth - 1);
                    else if (ch === '>' && expressionDepth === 0) return i;
                }
                return text.length - 1;
            }

            function highlightSvelteExpression(expression) {
                var isComplex = /[()=><]/.test(expression);
                var bracketClass = isComplex ? 'web-bracket-3' : 'web-bracket-0';
                var innerDepth = isComplex ? 1 : 0;
                return '<span class="' + bracketClass + '">{</span>' +
                    highlightWebCode(expression, innerDepth) +
                    '<span class="' + bracketClass + '">}</span>';
            }

            function highlightMarkupTag(tag, svelteExpressions) {
                if (/^<!DOCTYPE/i.test(tag)) {
                    return '<span class="markup-doctype">' + escapeHtml(tag) + '</span>';
                }

                var result = '';
                var i = 0;
                var hasTagName = false;
                while (i < tag.length) {
                    var ch = tag[i];
                    if (tag.slice(i, i + 2) === '</' || tag.slice(i, i + 2) === '/>') {
                        result += '<span class="markup-angle">' + escapeHtml(tag.slice(i, i + 2)) + '</span>';
                        i += 2;
                        continue;
                    }
                    if (ch === '<' || ch === '>') {
                        result += '<span class="markup-angle">' + escapeHtml(ch) + '</span>';
                        i++;
                        continue;
                    }
                    if (ch === '"' || ch === "'") {
                        var quote = ch;
                        var stringStart = i;
                        i++;
                        while (i < tag.length && tag[i] !== quote) {
                            if (tag[i] === '\\\\') i++;
                            i++;
                        }
                        if (i < tag.length) i++;
                        result += '<span class="markup-string">' + escapeHtml(tag.slice(stringStart, i)) + '</span>';
                        continue;
                    }
                    if (svelteExpressions && ch === '{') {
                        var expressionEnd = findMarkupExpressionEnd(tag, i);
                        result += highlightSvelteExpression(tag.slice(i + 1, expressionEnd));
                        i = expressionEnd + 1;
                        continue;
                    }
                    if (/[A-Za-z_:@#-]/.test(ch)) {
                        var nameStart = i;
                        i++;
                        while (i < tag.length && /[A-Za-z0-9_:@#.-]/.test(tag[i])) i++;
                        var className = hasTagName ? 'markup-attribute' : 'markup-tag';
                        result += '<span class="' + className + '">' + escapeHtml(tag.slice(nameStart, i)) + '</span>';
                        hasTagName = true;
                        continue;
                    }
                    result += escapeHtml(ch);
                    i++;
                }
                return result;
            }

            function highlightMarkup(code, svelteExpressions) {
                var result = '';
                var i = 0;
                while (i < code.length) {
                    if (code.slice(i, i + 4) === '<!--') {
                        var commentEnd = code.indexOf('-->', i + 4);
                        if (commentEnd < 0) commentEnd = code.length - 3;
                        commentEnd += 3;
                        result += '<span class="markup-comment">' + escapeHtml(code.slice(i, commentEnd)) + '</span>';
                        i = commentEnd;
                        continue;
                    }
                    if (code[i] === '<') {
                        var tagEnd = findMarkupTagEnd(code, i);
                        result += highlightMarkupTag(code.slice(i, tagEnd + 1), svelteExpressions);
                        i = tagEnd + 1;
                        continue;
                    }
                    if (svelteExpressions && code[i] === '{') {
                        var expressionEnd = findMarkupExpressionEnd(code, i);
                        result += highlightSvelteExpression(code.slice(i + 1, expressionEnd));
                        i = expressionEnd + 1;
                        continue;
                    }
                    result += escapeHtml(code[i]);
                    i++;
                }
                return result;
            }

            function highlightHtml(code) {
                return highlightMarkup(code, false);
            }

            function highlightSvelte(code) {
                var result = '';
                var lastIndex = 0;
                var embeddedBlock = /(<script\\b[^>]*>)([\\s\\S]*?)(<\\/script\\s*>)|(<style\\b[^>]*>)([\\s\\S]*?)(<\\/style\\s*>)/gi;
                var match;

                while ((match = embeddedBlock.exec(code)) !== null) {
                    result += highlightMarkup(code.slice(lastIndex, match.index), true);
                    if (match[1]) {
                        result += highlightMarkup(match[1], true);
                        result += highlightWebCode(match[2]);
                        result += highlightMarkup(match[3], true);
                    } else {
                        result += highlightMarkup(match[4], true);
                        result += highlightWebCode(match[5]);
                        result += highlightMarkup(match[6], true);
                    }
                    lastIndex = match.index + match[0].length;
                }

                result += highlightMarkup(code.slice(lastIndex), true);
                return result;
            }

            // Apply syntax highlighting
            // NOTE: HTML blocks are NOT highlighted here - they get their own handling later
            // to avoid corrupting the code content before it's used in the iframe srcdoc
            document.querySelectorAll('pre code').forEach(function(block) {
                var lang = block.parentElement.getAttribute('data-lang') || '';
                var langLower = lang.toLowerCase();
                if (langLower === 'python' || langLower === 'rust' || langLower === 'javascript' || 
                    langLower === 'js' || langLower === 'typescript' || langLower === 'ts' || langLower === 'svelte' ||
                    langLower === 'json' || langLower === 'zen' || langLower === 'excalidraw') {
                    var code = block.textContent || '';
                    // Zen uses Python highlighting; Svelte handles markup and script regions.
                    var hlLang = (langLower === 'zen') ? 'python' :
                                 (langLower === 'excalidraw') ? 'json' : langLower;
                    block.innerHTML = highlightCode(code, hlLang);
                }
            });
            // Transform code blocks to have tabs
            var codeBlockId = 0; // Count Python and Rust blocks to match parser
            var zefSlidesRequestId = 0;
            var excalidrawBlockId = 0; // Count excalidraw blocks for identification
            var codeBlocks = {}; // Store code content for each block
            var blockLanguages = {}; // Store language for each block
            window._zefCodeBlocks = codeBlocks; // Expose for export modal

            // Stored Svelte components are source-backed embeds, not document code blocks.
            document.querySelectorAll('.zef-svelte-embed').forEach(function(container) {
                var hash = container.getAttribute('data-zef-svelte-embed-hash');
                var compileBtn = container.querySelector('.zef-svelte-embed-compile');
                var rendered = container.querySelector('.zef-svelte-embed-rendered');
                var source = container.querySelector('.svelte-source-code');
                var heightButton = container.querySelector('.zef-svelte-embed-height');
                var tabs = container.querySelectorAll('[data-zef-svelte-embed-tab]');
                tabs.forEach(function(tab) {
                    tab.onclick = function() {
                        var tabName = tab.getAttribute('data-zef-svelte-embed-tab');
                        tabs.forEach(function(item) { item.classList.remove('active'); });
                        tab.classList.add('active');
                        rendered.classList.toggle('active', tabName === 'rendered');
                        source.classList.toggle('active', tabName === 'source');
                    };
                });
                if (heightButton && source) {
                    heightButton.onclick = function() {
                        source.classList.toggle('height-collapsed');
                        heightButton.classList.toggle('active');
                    };
                }
                if (compileBtn && hash) {
                    compileBtn.onclick = function() {
                        if (compileBtn.classList.contains('running') || compileBtn.disabled) return;
                        compileBtn.classList.add('running');
                        compileBtn.textContent = 'Compiling...';
                        vscode.postMessage({ type: 'compileZefSvelteEmbed', hash: hash });
                    };
                }
                // Stored embeds bypass the regular Svelte-fence transformer, so
                // they need their own width handles.
                addWidthResizeHandle(container);
            });

            // Compile all Svelte blocks (called from the top-right button)
            window.compileAllSvelte = function() {
                var containers = document.querySelectorAll('.svelte-container');
                containers.forEach(function(container) {
                    var blockId = container.getAttribute('data-block-id');
                    if (blockId && codeBlocks[blockId]) {
                        var btn = document.getElementById('compile-btn-' + blockId);
                        if (btn && !btn.classList.contains('running')) {
                            btn.classList.add('running');
                            btn.innerHTML = 'Compiling...';
                        }
                        vscode.postMessage({
                            type: 'runCode',
                            code: codeBlocks[blockId],
                            blockId: parseInt(blockId),
                            language: 'svelte'
                        });
                    }
                });
            };

            // Note: vscode is already acquired at the top of this script

            // Handle checkbox clicks to toggle task list items
            document.addEventListener('change', function(event) {
                var target = event.target;
                if (target.tagName === 'INPUT' && target.type === 'checkbox') {
                    // Only count checkboxes that are in list items (task list checkboxes)
                    // Exclude checkboxes in code blocks, output areas, etc.
                    if (!target.closest('li')) {
                        return; // Not a task list checkbox
                    }
                    
                    // Find the checkbox index by counting only task list checkboxes
                    var taskCheckboxes = document.querySelectorAll('li > input[type="checkbox"]');
                    var index = -1;
                    for (var i = 0; i < taskCheckboxes.length; i++) {
                        if (taskCheckboxes[i] === target) {
                            index = i;
                            break;
                        }
                    }
                    if (index >= 0) {
                        vscode.postMessage({
                            type: 'toggleCheckbox',
                            index: index,
                            checked: target.checked
                        });
                    }
                }
            });

            // Handle wiki link clicks: [[Page Name]]
            document.addEventListener('click', function(event) {
                var link = event.target.closest('a.wiki-link');
                if (link) {
                    event.preventDefault();
                    var target = link.getAttribute('data-target');
                    if (target) {
                        vscode.postMessage({ type: 'openWikiLink', target: target });
                    }
                }
            });

            function getCodeLanguageLabel(language) {
                var normalized = (language || 'code').toLowerCase();
                var labels = {
                    py: 'Python', python: 'Python',
                    rs: 'Rust', rust: 'Rust',
                    js: 'JavaScript', javascript: 'JavaScript',
                    ts: 'TypeScript', typescript: 'TypeScript',
                    json: 'JSON', zen: 'Zen',
                    bash: 'Bash', sh: 'Shell', shell: 'Shell',
                    html: 'HTML', css: 'CSS', sql: 'SQL',
                    yaml: 'YAML', yml: 'YAML', toml: 'TOML'
                };
                return labels[normalized] || normalized.charAt(0).toUpperCase() + normalized.slice(1);
            }

            function setCodeRunState(button, running) {
                if (!button) return;
                button.classList.toggle('running', running);
                var label = button.querySelector('.code-block-run-label');
                if (label) label.textContent = running ? 'Running' : 'Run';
            }

            function createCodeBlockHeader(language, options) {
                options = options || {};

                var header = document.createElement('div');
                header.className = 'code-block-tabs code-block-header';

                var languageLabel = document.createElement('div');
                languageLabel.className = 'code-block-lang';
                languageLabel.textContent = getCodeLanguageLabel(language);
                header.appendChild(languageLabel);

                var actions = document.createElement('div');
                actions.className = 'code-block-actions';

                var runButton = null;
                if (options.onRun) {
                    runButton = document.createElement('button');
                    runButton.className = 'code-block-run';
                    if (options.runButtonId) runButton.id = options.runButtonId;
                    runButton.innerHTML = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3 2.25L9 6 3 9.75Z" fill="currentColor"></path></svg><span class="code-block-run-label">Run</span>';
                    runButton.onclick = options.onRun;
                    actions.appendChild(runButton);
                }

                if (options.copy !== false) {
                    var copyButton = document.createElement('button');
                    copyButton.className = 'code-copy-btn';
                    copyButton.title = 'Copy to clipboard';
                    copyButton.setAttribute('aria-label', 'Copy code to clipboard');
                    copyButton.innerHTML = '<svg viewBox="0 0 24 24"><rect x="8" y="6" width="12" height="15" rx="1.5" ry="1.5"></rect><path d="M4 18V5a1.5 1.5 0 0 1 1.5-1.5h9"></path></svg>';
                    copyButton.onclick = function() { copyCodeBlock(copyButton); };
                    actions.appendChild(copyButton);
                }

                header.appendChild(actions);
                return { header: header, actions: actions, runButton: runButton };
            }

            document.querySelectorAll('[data-zef-entity-html]').forEach(function(container) {
                try {
                    var binaryHtml = atob(container.getAttribute('data-zef-entity-html') || '');
                    var htmlBytes = Uint8Array.from(binaryHtml, function(character) { return character.charCodeAt(0); });
                    var entityIframe = document.createElement('iframe');
                    entityIframe.className = 'svelte-preview-frame';
                    entityIframe.setAttribute('sandbox', 'allow-scripts');
                    entityIframe.setAttribute('title', 'Zef entity component');
                    entityIframe.srcdoc = new TextDecoder().decode(htmlBytes);
                    container.appendChild(entityIframe);
                } catch (error) {
                    container.textContent = 'Unable to display entity component: ' + error;
                }
            });

            document.querySelectorAll('pre').forEach(function(pre, preIndex) {
                // This source pane already belongs to a stored-component container.
                if (pre.hasAttribute('data-zef-svelte-embed-source')) return;
                var lang = pre.getAttribute('data-lang') || 'code';
                var langLower = lang.toLowerCase();
                var isPython = (langLower === 'python' || langLower === 'py');
                var isRust = (langLower === 'rust' || langLower === 'rs');
                var isJs = (langLower === 'javascript' || langLower === 'js');
                var isTs = (langLower === 'typescript' || langLower === 'ts');
                var isMermaid = (langLower === 'mermaid');
                var isExcalidraw = (langLower === 'excalidraw' || langLower === 'exaclidraw');
                var isSvelte = (langLower === 'svelte');
                var isJson = (langLower === 'json');
                var isZen = (langLower === 'zen');
                var possibleSlidesSource = ((pre.querySelector('code') || {}).textContent || '').trimStart();
                var isZefSlides = langLower === 'zef' && possibleSlidesSource.indexOf('ET.ZefSlides(') === 0;
                var isHtml = (langLower === 'html');
                var isExecutable = ${JSON.stringify(Object.keys(RUNNABLE))}.indexOf(langLower) >= 0;
                
                // Only assign blockId to executable blocks to match the parser
                var currentBlockId = null;
                if (isExecutable) {
                    codeBlockId++;
                    currentBlockId = codeBlockId;
                }
                
                var codeElement = pre.querySelector('code');
                var codeContent = codeElement ? codeElement.textContent || '' : '';
                
                // Store the code and language for this block (Python, Rust, JavaScript, TypeScript)
                if (currentBlockId !== null) {
                    codeBlocks[currentBlockId] = codeContent;
                    blockLanguages[currentBlockId] = lang;
                }
                
                // Handle Excalidraw blocks specially
                if (isExcalidraw) {
                    console.log('[Excalidraw] Detected excalidraw block, lang:', lang, 'codeContent length:', codeContent.length);
                    var excalidrawContainer = document.createElement('div');
                    excalidrawContainer.className = 'code-block-container excalidraw-container';
                    // Assign a stable block ID for live updates
                    var currentExcalidrawBlockId = 'excalidraw-' + excalidrawBlockId;
                    excalidrawContainer.setAttribute('data-excalidraw-id', currentExcalidrawBlockId);
                    if (blockSourceLines[preIndex] !== undefined) {
                        excalidrawContainer.setAttribute('data-source-line', blockSourceLines[preIndex]);
                    }
                    excalidrawBlockId++;

                    var widthMode = pre.getAttribute('data-zef-width') || '';
                    if (widthMode === 'wide') {
                        excalidrawContainer.classList.add('excalidraw-wide');
                    } else if (widthMode === 'full') {
                        excalidrawContainer.classList.add('excalidraw-full');
                    }

                    var excalidrawTabsBar = document.createElement('div');
                    excalidrawTabsBar.className = 'code-block-tabs';

                    var excalidrawTabs = ['Rendered', 'Source Code'];
                    excalidrawTabs.forEach(function(tabName, index) {
                        var tab = document.createElement('button');
                        tab.className = 'code-block-tab' + (index === 0 ? ' active' : '');
                        tab.textContent = tabName;
                        tab.setAttribute('data-tab', tabName.toLowerCase().replace(' ', '-'));
                        tab.onclick = (function(thisContainer, thisTab) {
                            return function() {
                                thisContainer.querySelectorAll('.code-block-tab').forEach(function(t) {
                                    t.classList.remove('active');
                                });
                                thisTab.classList.add('active');
                                thisContainer.querySelectorAll('.code-block-content').forEach(function(c) {
                                    c.classList.remove('active');
                                });
                                var tabId = thisTab.getAttribute('data-tab');
                                thisContainer.querySelector('.excalidraw-' + tabId).classList.add('active');
                            };
                        })(excalidrawContainer, tab);
                        excalidrawTabsBar.appendChild(tab);
                    });

                    // Add inline edit toggle button (before full-width)
                    var excalidrawEditBtn = document.createElement('button');
                    excalidrawEditBtn.className = 'excalidraw-expand-btn excalidraw-edit-btn';
                    excalidrawEditBtn.style.marginLeft = 'auto';
                    excalidrawEditBtn.title = 'Edit';
                    excalidrawEditBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg>';
                    excalidrawTabsBar.appendChild(excalidrawEditBtn);

                    // Add full-width toggle button
                    var excalidrawFullWidthBtn = document.createElement('button');
                    excalidrawFullWidthBtn.className = 'excalidraw-expand-btn';
                    excalidrawFullWidthBtn.title = 'Full Width';
                    excalidrawFullWidthBtn.innerHTML = '<svg viewBox="0 0 24 24"><polyline points="9 6 3 12 9 18"></polyline><polyline points="15 6 21 12 15 18"></polyline><line x1="3" y1="12" x2="21" y2="12"></line></svg>';
                    excalidrawFullWidthBtn.onclick = (function(container, btn) {
                        return function() {
                            container.classList.toggle('full-width');
                            if (container.classList.contains('full-width')) {
                                btn.title = 'Restore Width';
                                btn.classList.add('active');
                            } else {
                                btn.title = 'Full Width';
                                btn.classList.remove('active');
                            }
                        };
                    })(excalidrawContainer, excalidrawFullWidthBtn);
                    excalidrawTabsBar.appendChild(excalidrawFullWidthBtn);

                    excalidrawEditBtn.onclick = (function(rawJson, container, fullWidthBtn) {
                        return function() {
                            // If already editing this block, close (Done)
                            if (activeInlineEditor && activeInlineEditor.blockId === container.getAttribute('data-excalidraw-id')) {
                                closeActiveInlineEditor(true);
                                return;
                            }

                            // Close any other active inline editor first
                            closeActiveInlineEditor(true);

                            // Auto-expand to full width if not already
                            if (!container.classList.contains('full-width')) {
                                container.classList.add('full-width');
                                fullWidthBtn.title = 'Restore Width';
                                fullWidthBtn.classList.add('active');
                            }

                            var blockId = container.getAttribute('data-excalidraw-id');

                            // Tell extension we're entering inline edit mode
                            vscode.postMessage({ type: 'enterInlineEdit', blockId: blockId });

                            // Parse the data
                            var data;
                            try {
                                data = JSON.parse(rawJson || '{}');
                                if (!data.elements) {
                                    data = { type: 'excalidraw', version: 2, elements: [], appState: { viewBackgroundColor: '#121212' }, files: {} };
                                }
                            } catch (e) {
                                data = { type: 'excalidraw', version: 2, elements: [], appState: { viewBackgroundColor: '#121212' }, files: {} };
                            }

                            // Update button to "Done" state
                            var editBtn = container.querySelector('.excalidraw-edit-btn');
                            if (editBtn) {
                                editBtn.classList.add('active');
                                editBtn.innerHTML = '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>';
                                editBtn.title = 'Finish editing';
                            }

                            // Load editor (on demand) then mount
                            loadExcalidrawEditor().then(function() {
                                // Hide rendered SVG
                                var rendered = container.querySelector('.excalidraw-rendered');
                                if (rendered) rendered.style.display = 'none';

                                // Create editor container with resize handle
                                var editorDiv = document.createElement('div');
                                editorDiv.className = 'excalidraw-inline-editor';
                                var resizeHandle = createResizeHandle(editorDiv);
                                // Insert after tabs bar
                                var tabsBar = container.querySelector('.code-block-tabs');
                                if (tabsBar && tabsBar.nextSibling) {
                                    container.insertBefore(editorDiv, tabsBar.nextSibling);
                                } else {
                                    container.appendChild(editorDiv);
                                }
                                // Place resize handle after editor div
                                editorDiv.after(resizeHandle);

                                // Mount Excalidraw
                                var handle = window.mountExcalidraw(editorDiv, data);
                                activeInlineEditor = {
                                    blockId: blockId,
                                    handle: handle,
                                    container: container
                                };
                            }).catch(function(err) {
                                console.error('Failed to load Excalidraw editor:', err);
                                // Reset state on failure
                                var editBtn2 = container.querySelector('.excalidraw-edit-btn');
                                if (editBtn2) {
                                    editBtn2.classList.remove('active');
                                    editBtn2.innerHTML = '<svg viewBox="0 0 24 24"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg>';
                                    editBtn2.title = 'Edit inline';
                                }
                                vscode.postMessage({ type: 'exitInlineEdit' });
                            });
                        };
                    })(codeContent, excalidrawContainer, excalidrawFullWidthBtn);

                    // Add popout button (opens detached editor panel)
                    var excalidrawPopoutBtn = document.createElement('button');
                    excalidrawPopoutBtn.className = 'excalidraw-expand-btn';
                    excalidrawPopoutBtn.title = 'Open in separate panel';
                    excalidrawPopoutBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>';
                    excalidrawPopoutBtn.onclick = (function(rawJson, container) {
                        return function() {
                            try {
                                var data = JSON.parse(rawJson || '{}');
                                if (!data.elements) {
                                    data = { type: 'excalidraw', version: 2, elements: [], appState: { viewBackgroundColor: '#121212' }, files: {} };
                                }
                                var blockId = container.getAttribute('data-excalidraw-id');
                                vscode.postMessage({
                                    type: 'openExcalidrawEditor',
                                    data: data,
                                    blockId: blockId
                                });
                            } catch (e) {
                                console.error('Failed to parse Excalidraw JSON:', e);
                                vscode.postMessage({
                                    type: 'openExcalidrawEditor',
                                    data: { type: 'excalidraw', version: 2, elements: [], appState: { viewBackgroundColor: '#121212' }, files: {} },
                                    blockId: container.getAttribute('data-excalidraw-id') || 'excalidraw-0'
                                });
                            }
                        };
                    })(codeContent, excalidrawContainer);
                    excalidrawTabsBar.appendChild(excalidrawPopoutBtn);

                    var excalidrawLangIndicator = document.createElement('div');
                    excalidrawLangIndicator.className = 'code-block-lang';
                    excalidrawLangIndicator.textContent = 'Excalidraw';
                    excalidrawTabsBar.appendChild(excalidrawLangIndicator);

                    var excalidrawRenderedContent = document.createElement('div');
                    excalidrawRenderedContent.className = 'code-block-content excalidraw-rendered active';

                    var excalidrawSourceContent = document.createElement('div');
                    excalidrawSourceContent.className = 'code-block-content excalidraw-source-code';

                    // Insert container before pre (while pre is still in original DOM)
                    pre.parentNode.insertBefore(excalidrawContainer, pre);
                    excalidrawContainer.appendChild(excalidrawTabsBar);
                    excalidrawContainer.appendChild(excalidrawRenderedContent);
                    excalidrawContainer.appendChild(excalidrawSourceContent);
                    // Now move pre into the source content container
                    excalidrawSourceContent.appendChild(pre);

                    renderExcalidraw(excalidrawRenderedContent, codeContent, widthMode);
                    return;
                }

                // Render deck-shaped zef blocks with the same rendered/source model as Mermaid.
                if (isZefSlides) {
                    var slidesContainer = document.createElement('div');
                    slidesContainer.className = 'code-block-container mermaid-container zef-slides-container';
                    var slidesTabs = document.createElement('div');
                    slidesTabs.className = 'code-block-tabs';
                    ['Rendered', 'Source Code'].forEach(function(name, tabIndex) {
                        var tab = document.createElement('button');
                        tab.className = 'code-block-tab' + (tabIndex === 0 ? ' active' : '');
                        tab.textContent = name;
                        tab.onclick = function() {
                            slidesContainer.querySelectorAll('.code-block-tab').forEach(function(button) { button.classList.remove('active'); });
                            tab.classList.add('active');
                            slidesContainer.querySelector('.zef-slides-rendered').classList.toggle('active', name === 'Rendered');
                            slidesContainer.querySelector('.zef-slides-source').classList.toggle('active', name !== 'Rendered');
                        };
                        slidesTabs.appendChild(tab);
                    });
                    var popout = document.createElement('button');
                    popout.className = 'mermaid-export-btn'; popout.style.marginLeft = 'auto'; popout.title = 'Open in separate slide window';
                    popout.innerHTML = '<svg viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>';
                    popout.onclick = function() { vscode.postMessage({ type: 'openSlidesPanel' }); };
                    slidesTabs.appendChild(popout);
                    var fullWidth = document.createElement('button');
                    fullWidth.className = 'excalidraw-expand-btn'; fullWidth.title = 'Full Width';
                    fullWidth.innerHTML = '<svg viewBox="0 0 24 24"><polyline points="9 6 3 12 9 18"></polyline><polyline points="15 6 21 12 15 18"></polyline><line x1="3" y1="12" x2="21" y2="12"></line></svg>';
                    fullWidth.onclick = function() {
                        slidesContainer.classList.toggle('full-width');
                        var expanded = slidesContainer.classList.contains('full-width');
                        fullWidth.title = expanded ? 'Restore Width' : 'Full Width';
                        fullWidth.classList.toggle('active', expanded);
                    };
                    slidesTabs.appendChild(fullWidth);
                    var label = document.createElement('div'); label.className = 'code-block-lang'; label.textContent = 'Zef Slides'; slidesTabs.appendChild(label);
                    var rendered = document.createElement('div'); rendered.className = 'code-block-content zef-slides-rendered active'; rendered.textContent = 'Rendering Zef Slides…';
                    var source = document.createElement('div'); source.className = 'code-block-content zef-slides-source';
                    pre.parentNode.insertBefore(slidesContainer, pre);
                    slidesContainer.appendChild(slidesTabs); slidesContainer.appendChild(rendered); slidesContainer.appendChild(source);
                    source.appendChild(pre);
                    var requestId = 'slides-' + (++zefSlidesRequestId);
                    slidesContainer.setAttribute('data-zef-slides-request', requestId);
                    vscode.postMessage({ type: 'renderSlides', requestId: requestId, source: codeContent });
                    return;
                }

                // Handle mermaid blocks specially
                if (isMermaid) {
                    // Create container for mermaid with tabs
                    var mermaidContainer = document.createElement('div');
                    mermaidContainer.className = 'code-block-container mermaid-container';
                    if (blockSourceLines[preIndex] !== undefined) {
                        mermaidContainer.setAttribute('data-source-line', blockSourceLines[preIndex]);
                    }

                    // Create tabs bar
                    var mermaidTabsBar = document.createElement('div');
                    mermaidTabsBar.className = 'code-block-tabs';
                    
                    var mermaidTabs = ['Rendered', 'Source Code'];
                    mermaidTabs.forEach(function(tabName, index) {
                        var tab = document.createElement('button');
                        tab.className = 'code-block-tab' + (index === 0 ? ' active' : '');
                        tab.textContent = tabName;
                        tab.setAttribute('data-tab', tabName.toLowerCase().replace(' ', '-'));
                        tab.onclick = (function(thisContainer, thisTab) {
                            return function() {
                                thisContainer.querySelectorAll('.code-block-tab').forEach(function(t) {
                                    t.classList.remove('active');
                                });
                                thisTab.classList.add('active');
                                thisContainer.querySelectorAll('.code-block-content').forEach(function(c) {
                                    c.classList.remove('active');
                                });
                                var tabId = thisTab.getAttribute('data-tab');
                                thisContainer.querySelector('.mermaid-' + tabId).classList.add('active');
                            };
                        })(mermaidContainer, tab);
                        mermaidTabsBar.appendChild(tab);
                    });
                    
                    // Add SVG export button (icon only)
                    var mermaidExportBtn = document.createElement('button');
                    mermaidExportBtn.className = 'mermaid-export-btn';
                    mermaidExportBtn.style.marginLeft = 'auto';
                    mermaidExportBtn.title = 'Download as SVG';
                    mermaidExportBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>';
                    mermaidExportBtn.onclick = (function(container) {
                        return function() {
                            exportMermaidAsSvg(container);
                        };
                    })(mermaidContainer);
                    mermaidTabsBar.appendChild(mermaidExportBtn);

                    // Add full-width toggle button (icon only)
                    var mermaidFullWidthBtn = document.createElement('button');
                    mermaidFullWidthBtn.className = 'mermaid-export-btn';
                    mermaidFullWidthBtn.title = 'Full Width';
                    mermaidFullWidthBtn.innerHTML = '<svg viewBox="0 0 24 24"><polyline points="9 6 3 12 9 18"></polyline><polyline points="15 6 21 12 15 18"></polyline><line x1="3" y1="12" x2="21" y2="12"></line></svg>';
                    mermaidFullWidthBtn.onclick = (function(container, btn) {
                        return function() {
                            container.classList.toggle('full-width');
                            if (container.classList.contains('full-width')) {
                                btn.title = 'Restore Width';
                                btn.classList.add('active');
                            } else {
                                btn.title = 'Full Width';
                                btn.classList.remove('active');
                            }
                        };
                    })(mermaidContainer, mermaidFullWidthBtn);
                    mermaidTabsBar.appendChild(mermaidFullWidthBtn);

                    // Add pop-out button to open in full panel (icon only)
                    var mermaidExpandBtn = document.createElement('button');
                    mermaidExpandBtn.className = 'mermaid-export-btn';
                    mermaidExpandBtn.title = 'Pop Out';
                    mermaidExpandBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>';
                    mermaidExpandBtn.onclick = (function(container) {
                        return function() {
                            var rendered = container.querySelector('.mermaid-rendered .mermaid');
                            var svgEl = rendered ? rendered.querySelector('svg') : null;
                            if (svgEl) {
                                vscode.postMessage({
                                    type: 'openMermaidPanel',
                                    svg: svgEl.outerHTML
                                });
                            }
                        };
                    })(mermaidContainer);
                    mermaidTabsBar.appendChild(mermaidExpandBtn);

                    // Add language indicator
                    var mermaidLangIndicator = document.createElement('div');
                    mermaidLangIndicator.className = 'code-block-lang';
                    mermaidLangIndicator.textContent = 'Mermaid';
                    mermaidTabsBar.appendChild(mermaidLangIndicator);
                    
                    // Create "Rendered" content (the diagram)
                    var renderedContent = document.createElement('div');
                    renderedContent.className = 'code-block-content mermaid-rendered active';
                    var mermaidDiv = document.createElement('div');
                    mermaidDiv.className = 'mermaid';
                    mermaidDiv.textContent = codeContent;
                    renderedContent.appendChild(mermaidDiv);
                    
                    // Create "Source Code" content
                    var sourceContent = document.createElement('div');
                    sourceContent.className = 'code-block-content mermaid-source-code';
                    var sourceCode = document.createElement('pre');
                    sourceCode.setAttribute('data-lang', 'mermaid');
                    var sourceCodeInner = document.createElement('code');
                    sourceCodeInner.textContent = codeContent;
                    sourceCode.appendChild(sourceCodeInner);
                    sourceContent.appendChild(sourceCode);
                    
                    // Insert container
                    pre.parentNode.insertBefore(mermaidContainer, pre);
                    mermaidContainer.appendChild(mermaidTabsBar);
                    mermaidContainer.appendChild(renderedContent);
                    mermaidContainer.appendChild(sourceContent);
                    
                    // Remove original pre
                    pre.parentNode.removeChild(pre);
                    return; // Skip the rest of the loop for mermaid
                }
                
                // Handle HTML blocks with Rendered/Code tabs (no execution button)
                if (isHtml) {
                    // Create container for HTML with tabs
                    var htmlContainer = document.createElement('div');
                    htmlContainer.className = 'code-block-container html-container';
                    if (blockSourceLines[preIndex] !== undefined) {
                        htmlContainer.setAttribute('data-source-line', blockSourceLines[preIndex]);
                    }

                    // Create tabs bar
                    var htmlTabsBar = document.createElement('div');
                    htmlTabsBar.className = 'code-block-tabs';
                    
                    var htmlTabs = ['Rendered', 'Code'];
                    htmlTabs.forEach(function(tabName, index) {
                        var tab = document.createElement('button');
                        tab.className = 'code-block-tab' + (index === 0 ? ' active' : '');
                        tab.textContent = tabName;
                        tab.setAttribute('data-tab', tabName.toLowerCase());
                        tab.onclick = (function(thisContainer, thisTab) {
                            return function() {
                                thisContainer.querySelectorAll('.code-block-tab').forEach(function(t) {
                                    t.classList.remove('active');
                                });
                                thisTab.classList.add('active');
                                thisContainer.querySelectorAll('.code-block-content').forEach(function(c) {
                                    c.classList.remove('active');
                                });
                                var tabId = thisTab.getAttribute('data-tab');
                                thisContainer.querySelector('.html-' + tabId).classList.add('active');
                            };
                        })(htmlContainer, tab);
                        htmlTabsBar.appendChild(tab);
                    });
                    
                    // Add language indicator
                    var htmlLangIndicator = document.createElement('div');
                    htmlLangIndicator.className = 'code-block-lang';
                    htmlLangIndicator.textContent = 'HTML';
                    htmlTabsBar.appendChild(htmlLangIndicator);
                    
                    // Create "Rendered" content (the HTML preview in iframe)
                    var htmlRenderedContent = document.createElement('div');
                    htmlRenderedContent.className = 'code-block-content html-rendered active';
                    
                    // Add expand button
                    var htmlExpandBtn = document.createElement('button');
                    htmlExpandBtn.className = 'html-expand-btn';
                    htmlExpandBtn.title = 'Expand to fullscreen';
                    htmlExpandBtn.innerHTML = '<svg viewBox="0 0 24 24"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>';
                    htmlExpandBtn.onclick = (function(content) {
                        return function() {
                            openHtmlModal(content);
                        };
                    })(codeContent);
                    htmlRenderedContent.appendChild(htmlExpandBtn);
                    
                    var htmlIframe = document.createElement('iframe');
                    htmlIframe.className = 'html-preview-frame';
                    htmlIframe.setAttribute('sandbox', 'allow-scripts');
                    htmlIframe.srcdoc = codeContent;
                    htmlRenderedContent.appendChild(htmlIframe);
                    htmlRenderedContent.appendChild(createResizeHandle(htmlIframe));
                    
                    // Create "Code" content
                    var htmlCodeContent = document.createElement('div');
                    htmlCodeContent.className = 'code-block-content html-code';
                    var htmlSourcePre = document.createElement('pre');
                    htmlSourcePre.setAttribute('data-lang', 'html');
                    var htmlSourceCode = document.createElement('code');
                    htmlSourceCode.innerHTML = highlightHtml(codeContent);
                    htmlSourcePre.appendChild(htmlSourceCode);
                    htmlCodeContent.appendChild(htmlSourcePre);
                    
                    // Insert container
                    pre.parentNode.insertBefore(htmlContainer, pre);
                    htmlContainer.appendChild(htmlTabsBar);
                    htmlContainer.appendChild(htmlRenderedContent);
                    htmlContainer.appendChild(htmlCodeContent);
                    
                    // Remove original pre
                    pre.parentNode.removeChild(pre);
                    return; // Skip the rest of the loop for html
                }
                
                // Handle Svelte blocks with Compile button and Rendered/Source tabs
                if (isSvelte) {
                    // Store the code and language for this block
                    codeBlocks[currentBlockId] = codeContent;
                    blockLanguages[currentBlockId] = 'svelte';
                    
                    // Create container for svelte with tabs
                    var svelteContainer = document.createElement('div');
                    svelteContainer.className = 'code-block-container svelte-container';
                    svelteContainer.setAttribute('data-block-id', currentBlockId);
                    if (blockSourceLines[preIndex] !== undefined) {
                        svelteContainer.setAttribute('data-source-line', blockSourceLines[preIndex]);
                    }
                    
                    // Create tabs bar
                    var svelteTabsBar = document.createElement('div');
                    svelteTabsBar.className = 'code-block-tabs';
                    
                    var svelteHeaderActions = document.createElement('div');
                    svelteHeaderActions.className = 'svelte-header-actions';

                    // Check if we have existing rendered HTML for this block
                    var hasRenderedOutput = existingRenderedHtml && existingRenderedHtml[currentBlockId];
                    
                    // Add tabs - Rendered first, then Source Code
                    var svelteTabs = ['Rendered', 'Source Code'];
                    svelteTabs.forEach(function(tabName, index) {
                        var tab = document.createElement('button');
                        // If we have rendered output, Rendered is active; otherwise Source Code is active
                        var isActive = hasRenderedOutput ? (index === 0) : (index === 1);
                        tab.className = 'code-block-tab' + (isActive ? ' active' : '');
                        tab.textContent = tabName;
                        tab.setAttribute('data-tab', tabName.toLowerCase().replace(' ', '-'));
                        tab.onclick = (function(thisContainer, thisTab) {
                            return function() {
                                thisContainer.querySelectorAll('.code-block-tab').forEach(function(t) {
                                    t.classList.remove('active');
                                });
                                thisTab.classList.add('active');
                                thisContainer.querySelectorAll('.code-block-content').forEach(function(c) {
                                    c.classList.remove('active');
                                });
                                var tabId = thisTab.getAttribute('data-tab');
                                thisContainer.querySelector('.svelte-' + tabId).classList.add('active');

                                // Apply/remove dragged width depending on active tab
                                var draggedWidth = thisContainer.getAttribute('data-dragged-width');
                                if (tabId === 'rendered' && draggedWidth) {
                                    thisContainer.style.width = draggedWidth;
                                    thisContainer.style.minWidth = draggedWidth;
                                    thisContainer.style.maxWidth = draggedWidth;
                                    thisContainer.style.position = 'relative';
                                    thisContainer.style.left = '50%';
                                    thisContainer.style.transform = 'translateX(-50%)';
                                } else if (tabId === 'source-code') {
                                    thisContainer.style.width = '';
                                    thisContainer.style.minWidth = '';
                                    thisContainer.style.maxWidth = '';
                                    thisContainer.style.position = '';
                                    thisContainer.style.left = '';
                                    thisContainer.style.transform = '';
                                }
                            };
                        })(svelteContainer, tab);
                        svelteTabsBar.appendChild(tab);
                    });
                    
                    // Add Compile button (same style as Run button, aligned right)
                    var compileBtn = document.createElement('button');
                    compileBtn.className = 'code-block-run';
                    compileBtn.id = 'compile-btn-' + currentBlockId;
                    compileBtn.innerHTML = '▶ Compile';
                    compileBtn.setAttribute('data-block-id', currentBlockId);
                    compileBtn.onclick = (function(blockId) {
                        return function() {
                            var btn = document.getElementById('compile-btn-' + blockId);
                            if (btn.classList.contains('running')) return;
                            btn.classList.add('running');
                            btn.innerHTML = 'Compiling...';
                            
                            var code = codeBlocks[blockId];
                            var language = blockLanguages[blockId];
                            if (code) {
                                vscode.postMessage({
                                    type: 'runCode',
                                    code: code,
                                    blockId: blockId,
                                    language: language
                                });
                            }
                        };
                    })(currentBlockId);
                    svelteHeaderActions.appendChild(compileBtn);

                    // Add expand button to open in full panel
                    var svelteExpandBtn = document.createElement('button');
                    svelteExpandBtn.className = 'svelte-expand-btn';
                    svelteExpandBtn.id = 'svelte-expand-' + currentBlockId;
                    svelteExpandBtn.title = 'Open in full panel';
                    svelteExpandBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>';
                    svelteExpandBtn.onclick = (function(blockId, container) {
                        return function() {
                            // Get the current iframe HTML to send along
                            var iframe = container.querySelector('.svelte-preview-frame');
                            var html = iframe ? iframe.srcdoc : null;
                            vscode.postMessage({
                                type: 'openSveltePanel',
                                blockId: blockId,
                                html: html
                            });
                        };
                    })(currentBlockId, svelteContainer);
                    svelteHeaderActions.appendChild(svelteExpandBtn);

                    // Add language indicator with compile time placeholder.
                    var svelteLangIndicator = document.createElement('div');
                    svelteLangIndicator.className = 'code-block-lang';
                    svelteLangIndicator.innerHTML = 'Svelte <span class="compile-time" data-block-id="' + currentBlockId + '"></span>';
                    svelteHeaderActions.appendChild(svelteLangIndicator);
                    
                    // Create "Source Code" content (active if no rendered output)
                    var svelteSourceContent = document.createElement('div');
                    var svelteLineCount = codeContent.split('\\n').length;
                    svelteSourceContent.className = 'code-block-content svelte-source-code' + (hasRenderedOutput ? '' : ' active') + (svelteLineCount > 25 ? ' height-collapsed' : '');
                    if (svelteLineCount > 25) {
                        var svelteHeightBtn = document.createElement('button');
                        svelteHeightBtn.className = 'code-block-expand code-block-expand-height';
                        svelteHeightBtn.textContent = '⇕';
                        svelteHeightBtn.title = 'Toggle full height';
                        svelteHeightBtn.onclick = function() {
                            svelteSourceContent.classList.toggle('height-collapsed');
                            svelteHeightBtn.classList.toggle('active');
                        };
                        svelteHeaderActions.appendChild(svelteHeightBtn);
                    }

                    // Copy the component source, regardless of the active tab.
                    var svelteCopyBtn = document.createElement('button');
                    svelteCopyBtn.className = 'code-copy-btn';
                    svelteCopyBtn.title = 'Copy Svelte source';
                    svelteCopyBtn.setAttribute('aria-label', 'Copy Svelte source');
                    svelteCopyBtn.innerHTML = '<svg viewBox="0 0 24 24"><rect x="8" y="6" width="12" height="15" rx="1.5" ry="1.5"></rect><path d="M4 18V5a1.5 1.5 0 0 1 1.5-1.5h9"></path></svg>';
                    svelteCopyBtn.onclick = function() { copyCodeBlock(svelteCopyBtn); };
                    svelteHeaderActions.appendChild(svelteCopyBtn);
                    svelteTabsBar.appendChild(svelteHeaderActions);
                    var svelteSourcePre = document.createElement('pre');
                    svelteSourcePre.setAttribute('data-lang', 'svelte');
                    var svelteSourceCode = document.createElement('code');
                    svelteSourceCode.innerHTML = highlightCode(codeContent, 'svelte');
                    svelteSourcePre.appendChild(svelteSourceCode);
                    svelteSourceContent.appendChild(svelteSourcePre);
                    
                    // Create "Rendered" content (active if we have rendered output)
                    var svelteRenderedContent = document.createElement('div');
                    svelteRenderedContent.className = 'code-block-content svelte-rendered' + (hasRenderedOutput ? ' active' : '');
                    
                    // Check for existing rendered HTML for this block
                    if (hasRenderedOutput) {
                        // Show iframe with rendered content
                        var svelteIframe = document.createElement('iframe');
                        svelteIframe.className = 'svelte-preview-frame';
                        svelteIframe.setAttribute('sandbox', 'allow-scripts');
                        svelteIframe.setAttribute('data-block-id', currentBlockId);
                        svelteIframe.srcdoc = existingRenderedHtml[currentBlockId];
                        svelteRenderedContent.appendChild(svelteIframe);
                        svelteRenderedContent.appendChild(createResizeHandle(svelteIframe));
                    } else {
                        // Show placeholder message
                        var placeholder = document.createElement('div');
                        placeholder.className = 'svelte-placeholder';
                        placeholder.setAttribute('data-block-id', currentBlockId);
                        placeholder.innerHTML = '<div class="placeholder-text">Not yet compiled</div>';
                        svelteRenderedContent.appendChild(placeholder);
                    }
                    
                    // Insert container
                    pre.parentNode.insertBefore(svelteContainer, pre);
                    svelteContainer.appendChild(svelteTabsBar);
                    svelteContainer.appendChild(svelteSourceContent);
                    svelteContainer.appendChild(svelteRenderedContent);

                    // Add width resize handle to the outer container
                    addWidthResizeHandle(svelteContainer);

                    // Remove original pre
                    pre.parentNode.removeChild(pre);
                    return; // Skip the rest of the loop for svelte
                }
                
                // Handle JSON blocks - display only, no execution
                if (isJson) {
                    // Create simple container with just language indicator and code
                    var jsonContainer = document.createElement('div');
                    jsonContainer.className = 'code-block-container json-container';
                    if (blockSourceLines[preIndex] !== undefined) {
                        jsonContainer.setAttribute('data-source-line', blockSourceLines[preIndex]);
                    }

                    // Use the same compact header as ordinary code blocks.
                    var jsonHeaderBar = createCodeBlockHeader('json', { copy: true }).header;
                    
                    // Create code content
                    var jsonCodeContent = document.createElement('div');
                    jsonCodeContent.className = 'code-block-content active';
                    
                    // Insert container BEFORE moving the pre element
                    pre.parentNode.insertBefore(jsonContainer, pre);
                    jsonContainer.appendChild(jsonHeaderBar);
                    jsonContainer.appendChild(jsonCodeContent);
                    
                    // Now move pre into the code content
                    jsonCodeContent.appendChild(pre);
                    
                    return; // Skip the rest of the loop for json
                }
                
                // Handle Zen blocks - display only with Python highlighting, no execution
                if (isZen) {
                    // Create simple container with just language indicator and code
                    var zenContainer = document.createElement('div');
                    zenContainer.className = 'code-block-container zen-container';
                    if (blockSourceLines[preIndex] !== undefined) {
                        zenContainer.setAttribute('data-source-line', blockSourceLines[preIndex]);
                    }

                    // Use the same compact header as ordinary code blocks.
                    var zenHeaderBar = createCodeBlockHeader('zen', { copy: true }).header;
                    
                    // Create code content
                    var zenCodeContent = document.createElement('div');
                    zenCodeContent.className = 'code-block-content active';
                    
                    // Insert container BEFORE moving the pre element
                    pre.parentNode.insertBefore(zenContainer, pre);
                    zenContainer.appendChild(zenHeaderBar);
                    zenContainer.appendChild(zenCodeContent);
                    
                    // Now move pre into the code content
                    zenCodeContent.appendChild(pre);
                    
                    return; // Skip the rest of the loop for zen
                }
                
                // Create container
                var container = document.createElement('div');
                container.className = 'code-block-container';
                if (currentBlockId !== null) {
                    container.setAttribute('data-block-id', currentBlockId);
                }
                if (blockSourceLines[preIndex] !== undefined) {
                    container.setAttribute('data-source-line', blockSourceLines[preIndex]);
                }

                // Create one shared compact header: language left, quiet actions right.
                var canRun = isPython || isRust || isJs || isTs;
                var runHandler = canRun ? (function(thisBlockId, thisLang) {
                    return function() {
                        var btn = document.getElementById('run-btn-' + thisBlockId);
                        if (!btn || btn.classList.contains('running')) return;
                        setCodeRunState(btn, true);

                        vscode.postMessage({
                            type: 'runCode',
                            code: codeBlocks[thisBlockId],
                            blockId: thisBlockId,
                            language: thisLang
                        });
                    };
                })(currentBlockId, langLower) : null;
                var headerParts = createCodeBlockHeader(langLower, {
                    copy: true,
                    runButtonId: canRun ? 'run-btn-' + currentBlockId : undefined,
                    onRun: runHandler
                });
                var tabsBar = headerParts.header;

                // Create code content (always visible)
                var codeContent = document.createElement('div');
                codeContent.className = 'code-block-content active';
                codeContent.id = 'content-' + currentBlockId + '-code';
                
                // Check for existing output/side effects/figures from file
                var existingOutput = (currentBlockId !== null && existingOutputs[currentBlockId]) 
                    ? existingOutputs[currentBlockId] 
                    : null;
                var existingSideEffect = (currentBlockId !== null && existingSideEffects[currentBlockId]) 
                    ? existingSideEffects[currentBlockId] 
                    : null;
                var blockFigures = (currentBlockId !== null && existingFigures[currentBlockId]) 
                    ? existingFigures[currentBlockId] 
                    : null;
                
                var hasOutput = existingOutput || existingSideEffect || blockFigures;
                
                // Create inline output area (below code, not in a tab)
                var outputArea = document.createElement('div');
                outputArea.className = 'code-block-output-area' + (hasOutput ? ' has-content' : '');
                outputArea.id = 'output-area-' + currentBlockId;
                
                var outputHtml = '';
                
                // Result value
                outputHtml += '<div class="output-value" id="result-value-' + currentBlockId + '">';
                if (existingOutput) {
                    outputHtml += '<pre style="margin: 0; background: transparent;"><code>' + highlightCode(existingOutput, 'python') + '</code></pre>';
                }
                outputHtml += '</div>';
                
                // Determine if there are any side effects (matplotlib or other)
                var hasSideEffects = existingSideEffect || blockFigures;
                
                // Side Effects section: each ET.* entry rendered as its own UI component in order
                outputHtml += '<div id="side-effects-value-' + currentBlockId + '">';
                if (hasSideEffects) {
                    outputHtml += '<div class="side-effects-section">' +
                        '<div class="side-effects-separator">' +
                        '<div class="effects-label" onclick="toggleSideEffects(this)"><span class="effects-toggle">&#9660;</span> Side Effects</div>' +
                        '</div>' +
                        '<div class="side-effects-body">';
                    
                    var blockFigureData = (currentBlockId !== null && existingFigureData[currentBlockId])
                        ? existingFigureData[currentBlockId]
                        : null;
                    
                    if (existingSideEffect) {
                        var entries = parseSideEffectEntries(existingSideEffect);
                        var figIdx = 0;
                        for (var ei = 0; ei < entries.length; ei++) {
                            var entry = entries[ei];
                            if (entry.indexOf('ET.MatplotlibFigurePrinted') === 0) {
                                // Render as Image/Data View tabbed figure
                                var figSrc = (blockFigures && blockFigures[figIdx]) ? blockFigures[figIdx] : '';
                                var dataText = (blockFigureData && blockFigureData[figIdx]) ? blockFigureData[figIdx] : entry;
                                figIdx++;
                                if (figSrc) {
                                    outputHtml += '<div class="figure-tabbed">' +
                                        '<div class="figure-tab-bar">' +
                                        '<button class="figure-tab active" onclick="switchFigureTab(this, &#39;image&#39;)">Image</button>' +
                                        '<button class="figure-tab" onclick="switchFigureTab(this, &#39;data&#39;)">Data View</button>' +
                                        '</div>' +
                                        '<div class="figure-panel active" data-panel="image">' +
                                        '<div class="figure-wrapper">' +
                                        '<img src="' + figSrc + '" style="max-width: 100%; border-radius: 4px;" />' +
                                        '<button class="figure-expand-btn" onclick="expandFigure(this)" title="Expand image"><svg viewBox="0 0 24 24"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg></button>' +
                                        '<button class="figure-copy-btn" onclick="copyFigure(this)" title="Copy image"><svg viewBox="0 0 24 24"><rect x="8" y="6" width="12" height="15" rx="1.5" ry="1.5"></rect><path d="M4 18V5a1.5 1.5 0 0 1 1.5-1.5h9"></path></svg></button>' +
                                        '</div>' +
                                        '</div>' +
                                        '<div class="figure-panel" data-panel="data">' +
                                        '<div class="figure-data-view"><pre style="margin: 0; background: transparent;"><code>' + highlightCode(dataText, 'python') + '</code></pre></div>' +
                                        '</div>' +
                                        '</div>';
                                } else {
                                    outputHtml += '<div class="side-effect-item"><pre style="margin: 0; background: transparent;"><code>' + highlightCode(entry, 'python') + '</code></pre></div>';
                                }
                            } else {
                                // Non-matplotlib: render as minimal data view box
                                outputHtml += '<div class="side-effect-item"><pre style="margin: 0; background: transparent;"><code>' + highlightCode(entry, 'python') + '</code></pre></div>';
                            }
                        }
                    } else if (blockFigures) {
                        // Figures exist but no side effects text (legacy fallback)
                        for (var fi = 0; fi < blockFigures.length; fi++) {
                            var dataText = (blockFigureData && blockFigureData[fi]) ? blockFigureData[fi] : '';
                            outputHtml += '<div class="figure-tabbed">' +
                                '<div class="figure-tab-bar">' +
                                '<button class="figure-tab active" onclick="switchFigureTab(this, &#39;image&#39;)">Image</button>' +
                                '<button class="figure-tab" onclick="switchFigureTab(this, &#39;data&#39;)">Data View</button>' +
                                '</div>' +
                                '<div class="figure-panel active" data-panel="image">' +
                                '<div class="figure-wrapper">' +
                                '<img src="' + blockFigures[fi] + '" style="max-width: 100%; border-radius: 4px;" />' +
                                '<button class="figure-expand-btn" onclick="expandFigure(this)" title="Expand image"><svg viewBox="0 0 24 24"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg></button>' +
                                '<button class="figure-copy-btn" onclick="copyFigure(this)" title="Copy image"><svg viewBox="0 0 24 24"><rect x="8" y="6" width="12" height="15" rx="1.5" ry="1.5"></rect><path d="M4 18V5a1.5 1.5 0 0 1 1.5-1.5h9"></path></svg></button>' +
                                '</div>' +
                                '</div>' +
                                '<div class="figure-panel" data-panel="data">' +
                                '<div class="figure-data-view"><pre style="margin: 0; background: transparent;"><code>' + highlightCode(dataText, 'python') + '</code></pre></div>' +
                                '</div>' +
                                '</div>';
                        }
                    }
                    outputHtml += '</div>'; // close side-effects-body
                    outputHtml += '<div class="side-effects-collapsed-indicator">&#8942;</div>';
                    outputHtml += '</div>'; // close side-effects-section
                }
                outputHtml += '</div>';
                
                outputArea.innerHTML = outputHtml;
                
                // Insert container before pre
                pre.parentNode.insertBefore(container, pre);
                
                // Move pre into code content. Header actions are created separately.
                codeContent.appendChild(pre);

                // Assemble container
                container.appendChild(tabsBar);
                container.appendChild(codeContent);
                container.appendChild(outputArea);
            });

            // Context menu on title bars for "Jump to Source"
            (function() {
                var contextMenu = null;
                function removeContextMenu() {
                    if (contextMenu) {
                        contextMenu.remove();
                        contextMenu = null;
                    }
                }
                document.addEventListener('click', removeContextMenu);
                document.addEventListener('contextmenu', function(e) {
                    // Only intercept right-clicks on .code-block-tabs title bars
                    var tabsBar = e.target.closest('.code-block-tabs');
                    if (!tabsBar) return;
                    var container = tabsBar.closest('.code-block-container');
                    if (!container) return;
                    var sourceLine = container.getAttribute('data-source-line');
                    if (sourceLine === null) return;

                    e.preventDefault();
                    removeContextMenu();

                    contextMenu = document.createElement('div');
                    contextMenu.className = 'zef-context-menu';
                    var item = document.createElement('button');
                    item.className = 'zef-context-menu-item';
                    item.textContent = 'Jump to Source';
                    item.onclick = function() {
                        vscode.postMessage({ type: 'scrollToSource', line: parseInt(sourceLine) });
                        removeContextMenu();
                    };
                    contextMenu.appendChild(item);
                    document.body.appendChild(contextMenu);

                    // Position the menu, keeping it within viewport
                    var x = e.clientX;
                    var y = e.clientY;
                    var menuRect = contextMenu.getBoundingClientRect();
                    if (x + menuRect.width > window.innerWidth) x = window.innerWidth - menuRect.width;
                    if (y + menuRect.height > window.innerHeight) y = window.innerHeight - menuRect.height;
                    contextMenu.style.left = x + 'px';
                    contextMenu.style.top = y + 'px';
                });
            })();

            // Add expand buttons to code blocks that overflow (defer to allow layout)
            requestAnimationFrame(function() {
                document.querySelectorAll('.code-block-container').forEach(function(container) {
                    var codeContent = container.querySelector('.code-block-content');
                    if (!codeContent) return;
                    var pre = codeContent.querySelector('pre');
                    if (!pre) return;

                    var tabsBar = container.querySelector('.code-block-tabs');
                    if (!tabsBar) return;
                    var langIndicator = tabsBar.querySelector('.code-block-lang');

                    // Toggle full height button for long code blocks (>25 lines)
                    var code = pre.querySelector('code');
                    var lineCount = (code || pre).textContent.split('\\n').length;
                    var hasRunBtn = !!tabsBar.querySelector('.code-block-run');

                    if (lineCount > 25) {
                        codeContent.classList.add('height-collapsed');
                        var heightBtn = document.createElement('button');
                        heightBtn.className = 'code-block-expand code-block-expand-height';
                        heightBtn.textContent = '⇕';
                        heightBtn.title = 'Toggle full height';
                        heightBtn.onclick = function() {
                            codeContent.classList.toggle('height-collapsed');
                            heightBtn.classList.toggle('active');
                        };
                        var actions = tabsBar.querySelector('.code-block-actions');
                        if (actions) {
                            actions.insertBefore(heightBtn, actions.querySelector('.code-copy-btn'));
                        } else if (langIndicator) {
                            if (!hasRunBtn) {
                                langIndicator.style.marginLeft = '0';
                                heightBtn.style.marginLeft = 'auto';
                            }
                            tabsBar.insertBefore(heightBtn, langIndicator);
                        } else {
                            if (!hasRunBtn) {
                                heightBtn.style.marginLeft = 'auto';
                            }
                            tabsBar.appendChild(heightBtn);
                        }
                    }

                    // Toggle width button for wide code blocks
                    if (pre.scrollWidth <= pre.clientWidth) return;

                    var expandBtn = document.createElement('button');
                    expandBtn.className = 'code-block-expand';
                    expandBtn.textContent = '⇔';
                    expandBtn.title = 'Expand code block';
                    expandBtn.onclick = function() {
                        container.classList.toggle('expanded');
                        expandBtn.classList.toggle('active');
                    };
                    var actions = tabsBar.querySelector('.code-block-actions');
                    if (actions) {
                        actions.insertBefore(expandBtn, actions.querySelector('.code-copy-btn'));
                    } else if (langIndicator) {
                        if (!hasRunBtn && !tabsBar.querySelector('.code-block-expand')) {
                            expandBtn.style.marginLeft = 'auto';
                            langIndicator.style.marginLeft = '0';
                        }
                        tabsBar.insertBefore(expandBtn, langIndicator);
                    } else {
                        if (!hasRunBtn && !tabsBar.querySelector('.code-block-expand')) {
                            expandBtn.style.marginLeft = 'auto';
                        }
                        tabsBar.appendChild(expandBtn);
                    }
                });
            });

            // Show "Compile All Svelte" button if there are svelte blocks
            if (document.querySelectorAll('.svelte-container').length > 0) {
                var compileAllBtn = document.querySelector('.compile-all-trigger');
                if (compileAllBtn) {
                    compileAllBtn.classList.add('visible');
                }
            }

            // Handle messages from the extension
            window.addEventListener('message', function(event) {
                var message = event.data;
                
                if (message.type === 'zefEntityResize') {
                    var resizedEntityFrames = Array.from(document.querySelectorAll('.zef-entity-render iframe.svelte-preview-frame'));
                    var resizedEntityFrame = resizedEntityFrames.find(function(frame) { return frame.contentWindow === event.source; });
                    var requestedHeight = Number(message.height);
                    if (resizedEntityFrame && Number.isFinite(requestedHeight)) {
                        resizedEntityFrame.style.height = Math.max(120, Math.min(1600, Math.ceil(requestedHeight))) + 'px';
                    }
                } else if (message.type === 'zefEntityToggleFullWidth') {
                    var entityFrames = Array.from(document.querySelectorAll('.zef-entity-render iframe.svelte-preview-frame'));
                    var entityFrame = entityFrames.find(function(frame) { return frame.contentWindow === event.source; });
                    var entityContainer = entityFrame && entityFrame.closest('.zef-entity-render');
                    if (entityContainer) entityContainer.classList.toggle('full-width');
                } else if (event.origin !== window.origin) {
                    return;     // the frames in the page may only send the two messages above
                } else if (message.type === 'slidesRendered') {
                    var slidesContainer = document.querySelector('[data-zef-slides-request="' + message.requestId + '"]');
                    if (!slidesContainer) return;
                    var rendered = slidesContainer.querySelector('.zef-slides-rendered');
                    if (message.error) {
                        rendered.textContent = 'Zef Slides: ' + message.error;
                        rendered.style.cssText = 'padding: 1rem; color: #fb7185;';
                    } else {
                        var frame = document.createElement('iframe');
                        frame.title = 'Rendered Zef Slides'; frame.className = 'zef-slides-frame'; frame.allowFullscreen = true; frame.sandbox = 'allow-scripts'; frame.allow = 'clipboard-write'; frame.srcdoc = message.runtimeHtml;
                        frame.onload = function() { frame.contentWindow.postMessage({ type: 'setDeck', deck: message.deck }, '*'); };
                        rendered.textContent = ''; rendered.appendChild(frame);
                    }
                } else if (message.type === 'cellResult') {
                    var blockId = message.blockId;
                    var result = message.result;
                    
                    // Reset run button
                    var runBtn = document.getElementById('run-btn-' + blockId);
                    if (runBtn) {
                        setCodeRunState(runBtn, false);
                    }
                    
                    // Update result tab
                    var resultValue = document.getElementById('result-value-' + blockId);
                    if (resultValue) {
                        var html = '';
                        
                        if (result.status === 'error') {
                            html = '<span style="color: #e06c75;">' + 
                                   (result.error ? escapeHtml(result.error.type + ': ' + result.error.message) : 'Error') +
                                   '</span>';
                            if (result.error && result.error.traceback) {
                                html += '<pre style="color: #e06c75; margin-top: 8px; font-size: 0.75rem; opacity: 0.8;">' + 
                                        escapeHtml(result.error.traceback) + '</pre>';
                            }
                        } else {
                            // Show return value (the evaluated expression) - this is the primary result
                            if (result.result !== undefined && result.result !== null && result.result !== 'None') {
                                // Always use Python highlighting for results (zef expressions are Python-like)
                                html += '<pre style="margin: 0; background: transparent;"><code>' + 
                                        highlightCode(String(result.result), 'python') + '</code></pre>';
                            }
                            // Show stdout if any (as secondary, dimmer output)
                            if (result.stdout && result.stdout.trim()) {
                                if (html) {
                                    html += '<div style="margin-top: 12px; padding-top: 8px; border-top: 1px solid var(--border-color);">';
                                    html += '<div style="font-size: 0.65rem; text-transform: uppercase; letter-spacing: 0.1em; color: var(--text-dim); margin-bottom: 4px;">stdout</div>';
                                }
                                html += '<div style="color: var(--text-dim); white-space: pre-wrap; font-family: monospace; opacity: 0.8;">' + 
                                        escapeHtml(result.stdout) + '</div>';
                                if (result.result) {
                                    html += '</div>';
                                }
                            }
                            // Show matplotlib figures if any — these are rendered inside sideEffectsValue below
                            // (figures are side effects, rendered as type-specific UI elements)
                            
                            // If nothing to show
                            if (!html && !(result.figures && result.figures.length > 0)) {
                                html = '<span style="color: var(--text-dim); font-style: italic;">Executed successfully (no result)</span>';
                            }
                        }
                        
                        resultValue.innerHTML = html;
                    }
                    
                    // Update side effects in inline output area
                    // Each side effect is rendered as its own UI component in order
                    var sideEffectsValue = document.getElementById('side-effects-value-' + blockId);
                    if (sideEffectsValue) {
                        var hasFigures = result.figures && result.figures.length > 0;
                        var hasEffects = result.side_effects && result.side_effects.length > 0;
                        
                        if (hasFigures || hasEffects) {
                            var seHtml = '<div class="side-effects-section">' +
                                '<div class="side-effects-separator"><div class="effects-label" onclick="toggleSideEffects(this)"><span class="effects-toggle">&#9660;</span> Side Effects</div></div>' +
                                '<div class="side-effects-body">';
                            
                            var renderedFigures = new Set();
                            if (hasEffects) {
                                var figIdx = 0;
                                result.side_effects.forEach(function(effect) {
                                    if (effect.what === 'matplotlib_figure') {
                                        // Render as Image/Data View tabbed figure
                                        var figureIndex = Number.isInteger(effect.figure_index) ? effect.figure_index : figIdx;
                                        var fig = (result.figures && result.figures[figureIndex]) ? result.figures[figureIndex] : null;
                                        if (fig) { renderedFigures.add(figureIndex); }
                                        figIdx++;
                                        var dataText = 'ET.MatplotlibFigurePrinted(' + effect.content + ')';
                                        if (fig) {
                                            seHtml += '<div class="figure-tabbed">' +
                                                '<div class="figure-tab-bar">' +
                                                '<button class="figure-tab active" onclick="switchFigureTab(this, &#39;image&#39;)">Image</button>' +
                                                '<button class="figure-tab" onclick="switchFigureTab(this, &#39;data&#39;)">Data View</button>' +
                                                '</div>' +
                                                '<div class="figure-panel active" data-panel="image">' +
                                                '<div class="figure-wrapper">' +
                                                '<img src="data:' + fig.mime + ';base64,' + fig.data + '" ' +
                                                'style="max-width: 100%; border-radius: 4px;" />' +
                                                '<button class="figure-expand-btn" onclick="expandFigure(this)" title="Expand image"><svg viewBox="0 0 24 24"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg></button>' +
                                                '<button class="figure-copy-btn" onclick="copyFigure(this)" title="Copy image"><svg viewBox="0 0 24 24"><rect x="8" y="6" width="12" height="15" rx="1.5" ry="1.5"></rect><path d="M4 18V5a1.5 1.5 0 0 1 1.5-1.5h9"></path></svg></button>' +
                                                '</div>' +
                                                '</div>' +
                                                '<div class="figure-panel" data-panel="data">' +
                                                '<div class="figure-data-view"><pre style="margin: 0; background: transparent;"><code>' + highlightCode(dataText, 'python') + '</code></pre></div>' +
                                                '</div>' +
                                                '</div>';
                                        } else {
                                            seHtml += '<div class="side-effect-item"><pre style="margin: 0; background: transparent;"><code>' + highlightCode(dataText, 'python') + '</code></pre></div>';
                                        }
                                    } else {
                                        // Non-matplotlib: render as minimal data view box
                                        var escapedContent = effect.content.replace(/\\n/g, '\\\\n');
                                        var entryText;
                                        if (effect.what === 'stdout') {
                                            entryText = 'ET.StdOutPrinted(\\'' + escapedContent + '\\')';
                                        } else {
                                            entryText = 'ET.UnmanagedEffect(what=\\'' + effect.what + '\\', content=\\'' + escapedContent + '\\')';
                                        }
                                        seHtml += '<div class="side-effect-item"><pre style="margin: 0; background: transparent;"><code>' + highlightCode(entryText, 'python') + '</code></pre></div>';
                                    }
                                });
                            }
                            if (hasFigures) {
                                // Local images must survive missing/partial hash-store uploads,
                                // including results that also contain stdout or stderr.
                                result.figures.forEach(function(fig, index) {
                                    if (renderedFigures.has(index)) { return; }
                                    seHtml += '<div class="figure-tabbed">' +
                                        '<div class="figure-tab-bar">' +
                                        '<button class="figure-tab active" onclick="switchFigureTab(this, &#39;image&#39;)">Image</button>' +
                                        '<button class="figure-tab" onclick="switchFigureTab(this, &#39;data&#39;)">Data View</button>' +
                                        '</div>' +
                                        '<div class="figure-panel active" data-panel="image">' +
                                        '<div class="figure-wrapper">' +
                                        '<img src="data:' + fig.mime + ';base64,' + fig.data + '" ' +
                                        'style="max-width: 100%; border-radius: 4px;" />' +
                                        '<button class="figure-expand-btn" onclick="expandFigure(this)" title="Expand image"><svg viewBox="0 0 24 24"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg></button>' +
                                        '<button class="figure-copy-btn" onclick="copyFigure(this)" title="Copy image"><svg viewBox="0 0 24 24"><rect x="8" y="6" width="12" height="15" rx="1.5" ry="1.5"></rect><path d="M4 18V5a1.5 1.5 0 0 1 1.5-1.5h9"></path></svg></button>' +
                                        '</div>' +
                                        '</div>' +
                                        '<div class="figure-panel" data-panel="data">' +
                                        '<div class="figure-data-view"><pre style="margin: 0; background: transparent;"><code></code></pre></div>' +
                                        '</div>' +
                                        '</div>';
                                });
                            }
                            
                            seHtml += '</div>'; // close side-effects-body
                            seHtml += '<div class="side-effects-collapsed-indicator">&#8942;</div>';
                            seHtml += '</div>'; // close side-effects-section
                            sideEffectsValue.innerHTML = seHtml;
                        } else {
                            sideEffectsValue.innerHTML = '';
                        }
                    }
                    
                    // Show inline output area
                    var outputArea = document.getElementById('output-area-' + blockId);
                    if (outputArea) {
                        outputArea.classList.add('has-content');
                    }
                }
                
                // Handle Svelte compilation results
                if (message.type === 'svelteResult') {
                    var blockId = message.blockId;
                    var result = message.result;
                    
                    // Reset compile button
                    var compileBtn = document.getElementById('compile-btn-' + blockId);
                    if (compileBtn) {
                        compileBtn.classList.remove('running');
                        compileBtn.innerHTML = '▶ Compile';
                    }
                    
                    // Update compile time display
                    var compileTimeSpan = document.querySelector('.compile-time[data-block-id="' + blockId + '"]');
                    if (compileTimeSpan) {
                        if (result.success) {
                            compileTimeSpan.textContent = result.compileTime + 'ms';
                            compileTimeSpan.style.color = '#98c379'; // Green
                        } else {
                            compileTimeSpan.textContent = 'error';
                            compileTimeSpan.style.color = '#e06c75'; // Red
                        }
                    }
                    
                    // Update the rendered content
                    var renderedContent = document.querySelector('.svelte-container[data-block-id="' + blockId + '"] .svelte-rendered');
                    if (renderedContent) {
                        // Clear existing content
                        renderedContent.innerHTML = '';

                        if (result.success && result.html) {
                            // Success: show iframe with rendered component
                            var iframe = document.createElement('iframe');
                            iframe.className = 'svelte-preview-frame';
                            iframe.setAttribute('sandbox', 'allow-scripts');
                            iframe.setAttribute('data-block-id', blockId);
                            iframe.srcdoc = result.html;
                            renderedContent.appendChild(iframe);
                            renderedContent.appendChild(createResizeHandle(iframe));
                        } else {
                            // Error: show error report directly (not in iframe) so it's copyable
                            var errorContainer = document.createElement('div');
                            errorContainer.className = 'svelte-error-report';
                            errorContainer.style.cssText = 'padding: 16px; font-family: monospace; font-size: 0.6rem; background: #1e1e1e; color: #e06c75; position: relative;';

                            // Copy button
                            var copyBtn = document.createElement('button');
                            copyBtn.textContent = 'Copy';
                            copyBtn.style.cssText = 'position: absolute; top: 8px; right: 8px; background: #333; color: #ccc; border: 1px solid #555; border-radius: 4px; padding: 4px 10px; cursor: pointer; font-size: 0.75rem;';
                            copyBtn.onmouseenter = function() { copyBtn.style.background = '#444'; };
                            copyBtn.onmouseleave = function() { copyBtn.style.background = '#333'; };

                            // Build error text
                            var errorText = result.error || 'Unknown error';
                            var details = result.errorDetails;
                            if (details) {
                                if (details.code) {
                                    errorText = '[' + details.code + '] ' + errorText;
                                }
                                if (details.line !== undefined) {
                                    errorText += '\\n\\nLocation: line ' + details.line + (details.column !== undefined ? ', column ' + details.column : '');
                                    if (details.endLine !== undefined) {
                                        errorText += ' to line ' + details.endLine + (details.endColumn !== undefined ? ', column ' + details.endColumn : '');
                                    }
                                }
                                if (details.frame) {
                                    errorText += '\\n\\n' + details.frame;
                                }
                            }

                            copyBtn.onclick = function() {
                                navigator.clipboard.writeText(errorText).then(function() {
                                    copyBtn.textContent = 'Copied!';
                                    setTimeout(function() { copyBtn.textContent = 'Copy'; }, 2000);
                                });
                            };

                            var errorPre = document.createElement('pre');
                            errorPre.style.cssText = 'margin: 0; white-space: pre-wrap; word-wrap: break-word; padding-right: 60px; user-select: text; -webkit-user-select: text;';
                            errorPre.textContent = errorText;

                            errorContainer.appendChild(copyBtn);
                            errorContainer.appendChild(errorPre);
                            renderedContent.appendChild(errorContainer);
                        }
                    }

                    // Switch to rendered tab and rename it based on result
                    var container = document.querySelector('.svelte-container[data-block-id="' + blockId + '"]');
                    if (container) {
                        container.querySelectorAll('.code-block-tab').forEach(function(t) {
                            t.classList.remove('active');
                            if (t.getAttribute('data-tab') === 'rendered') {
                                t.classList.add('active');
                                t.textContent = result.success ? 'Rendered' : 'Error Report';
                            }
                        });
                        container.querySelectorAll('.code-block-content').forEach(function(c) {
                            c.classList.remove('active');
                        });
                        var renderedTab = container.querySelector('.svelte-rendered');
                        if (renderedTab) {
                            renderedTab.classList.add('active');
                        }
                    }

                    // Update export modal if it's open
                    var modalRow = document.querySelector('.export-component-row[data-export-block-id="' + blockId + '"]');
                    if (modalRow && result.success && result.html) {
                        var statusEl = modalRow.querySelector('.export-component-status');
                        if (statusEl) {
                            statusEl.className = 'export-component-status rendered';
                            statusEl.textContent = 'Rendered';
                        }
                        // Enable Rendered and Both buttons, auto-select Both
                        modalRow.querySelectorAll('.export-mode-btn').forEach(function(btn) {
                            btn.classList.remove('disabled');
                            btn.classList.remove('active');
                            if (btn.getAttribute('data-mode') === 'both') btn.classList.add('active');
                        });
                    }
                }
                
                if (message.type === 'zefSvelteEmbedResult') {
                    var embed = document.querySelector('.zef-svelte-embed[data-zef-svelte-embed-hash="' + message.hash + '"]');
                    if (embed) {
                        var embedResult = message.result;
                        var embedCompileBtn = embed.querySelector('.zef-svelte-embed-compile');
                        var embedCompileTime = embed.querySelector('.zef-svelte-embed-compile-time');
                        var embedRendered = embed.querySelector('.zef-svelte-embed-rendered');
                        if (embedCompileBtn) {
                            embedCompileBtn.classList.remove('running');
                            embedCompileBtn.textContent = '▶ Compile';
                        }
                        if (embedCompileTime) {
                            embedCompileTime.textContent = embedResult.success ? embedResult.compileTime + 'ms' : 'error';
                            embedCompileTime.style.color = embedResult.success ? '#98c379' : '#e06c75';
                        }
                        if (embedRendered) {
                            embedRendered.innerHTML = '';
                            if (embedResult.success && embedResult.html) {
                                var embedIframe = document.createElement('iframe');
                                embedIframe.className = 'svelte-preview-frame';
                                embedIframe.setAttribute('sandbox', 'allow-scripts');
                                embedIframe.srcdoc = embedResult.html;
                                embedRendered.appendChild(embedIframe);
                                embedRendered.appendChild(createResizeHandle(embedIframe));
                            } else {
                                var embedError = document.createElement('pre');
                                embedError.className = 'svelte-error-report';
                                embedError.textContent = embedResult.error || 'Svelte compilation failed';
                                embedRendered.appendChild(embedError);
                            }
                        }
                        embed.querySelectorAll('[data-zef-svelte-embed-tab]').forEach(function(tab) {
                            tab.classList.toggle('active', tab.getAttribute('data-zef-svelte-embed-tab') === 'rendered');
                        });
                        embed.querySelector('.svelte-source-code').classList.remove('active');
                        embed.querySelector('.zef-svelte-embed-rendered').classList.add('active');
                    }
                }

                if (message.type === 'scrollToLine') {
                    // Find element with closest data-line attribute
                    var targetLine = message.line;
                    var elements = document.querySelectorAll('[data-line]');
                    var closest = null;
                    var closestDiff = Infinity;
                    elements.forEach(function(el) {
                        var line = parseInt(el.getAttribute('data-line'));
                        var diff = Math.abs(line - targetLine);
                        if (diff < closestDiff) {
                            closestDiff = diff;
                            closest = el;
                        }
                    });
                    if (closest) {
                        closest.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    }
                }
            });
        })();
    </script>
    ${mermaidUri ? `<script src="${mermaidUri}"></script>
    <script>
        // Initialize and render mermaid diagrams
        if (typeof mermaid !== 'undefined') {
            mermaid.initialize({
                theme: 'dark',
                startOnLoad: false,
                securityLevel: 'strict',
                suppressErrorRendering: true
            });
            // Render all mermaid diagrams (already created by the tab handling code)
            var mermaidNodes = document.querySelectorAll('.mermaid');
            if (mermaidNodes.length > 0) {
                mermaid.run({ nodes: mermaidNodes, suppressErrors: false }).catch(function(err) {
                    console.error('Mermaid render error:', err);
                    // On batch failure, try rendering each diagram individually
                    mermaidNodes.forEach(function(node, idx) {
                        mermaid.run({ nodes: [node], suppressErrors: false }).catch(function(e) {
                            console.error('Mermaid diagram ' + idx + ' failed:', e);
                        });
                    });
                });
            }
        } else {
            console.warn('Mermaid library not loaded');
        }
    </script>` : ''}
    ${katexJsUri ? `<script src="${katexJsUri}"></script>
    <script src="${katexAutoRenderUri}"></script>
    <script>
        // Initialize KaTeX auto-render for LaTeX math equations
        document.addEventListener("DOMContentLoaded", function() {
            if (typeof renderMathInElement !== 'undefined') {
                renderMathInElement(document.body, {
                    delimiters: [
                        {left: '$$', right: '$$', display: true},
                        {left: '$', right: '$', display: false},
                        {left: '\\\\[', right: '\\\\]', display: true},
                        {left: '\\\\(', right: '\\\\)', display: false}
                    ],
                    throwOnError: false,
                    ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code'],
                    ignoredClasses: ['mermaid']
                });
            }
        });
    </script>` : ''}
</body>
</html>`;
}
