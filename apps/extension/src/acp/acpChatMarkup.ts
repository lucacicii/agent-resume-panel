export const ACP_CHAT_MARKUP = `<div id="chat-workspace" class="chat-workspace">
    <div class="chat-pane">
      <header id="header">
        <div class="header-main">
          <img id="header-icon" class="header-icon" alt="" hidden>
          <div class="header-text">
            <div class="header-title-row">
              <div id="header-title">ACP Chat</div>
              <span id="status-pill" class="status-pill connecting">
                <span id="status-dot" class="status-dot connecting" aria-hidden="true"></span>
                <span id="status-label">connecting</span>
              </span>
            </div>
            <div id="header-meta"></div>
          </div>
        </div>
        <div class="header-actions">
          <span id="header-usage" class="header-usage" hidden></span>
          <button id="long-chat-memory-btn" class="memory-pill-btn" type="button" hidden title="Compact context" aria-label="Compact context">
            <svg class="memory-pill-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2h12v1.5H2V2zm0 10.5h12V14H2v-1.5zM7.25 4.5h1.5v2.2l1.6-1.6 1.06 1.06L8 9.6 4.59 6.16 5.65 5.1l1.6 1.6V4.5z"/></svg>
            <span id="long-chat-memory-label" class="memory-pill-label"></span>
          </button>
          <button id="dispatch-toggle" class="icon-btn dispatch-toggle" type="button" hidden title="Workers" aria-label="Workers">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 3A1.5 1.5 0 0 1 3 1.5h10A1.5 1.5 0 0 1 14.5 3v10a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 13V3zm1.5 0v10h10V3H3zm1.4 2.3 2.8 2.2-2.8 2.2.9 1.1L9.5 7.5 5.3 4.2l-.9 1.1zm4.6 4.2v1.4h3V9.5H9z"/></svg>
            <span id="dispatch-badge" class="dispatch-badge" hidden>0</span>
          </button>
          <button id="reconnect" class="icon-btn" type="button" title="Reconnect" aria-label="Reconnect">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 2v4h-4l1.45-1.45A4.5 4.5 0 1 0 12.4 9.5h1.53A6 6 0 1 1 12 3.5L13.5 2z"/></svg>
          </button>
        </div>
      </header>
      <main id="messages" class="chat-messages">
        <div id="empty-state" class="empty-state" hidden></div>
        <div id="messages-inner" class="chat-thread"></div>
      </main>
      <button id="scroll-bottom" class="scroll-bottom-btn" type="button" hidden title="Scroll to bottom" aria-label="Scroll to bottom">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 12.2 2.8 7l1.06-1.06L7.25 9.33V2h1.5v7.33l3.39-3.39L13.2 7 8 12.2z"/></svg>
      </button>
      <footer id="composer" class="composer-wrap">
        <div id="dispatch-decisions" class="dispatch-decisions" hidden aria-label="Pending decisions"></div>
        <div id="dispatch-active-strip" class="dispatch-active-strip" hidden aria-label="Active pipelines"></div>
        <div id="composer-card" class="composer-card">
          <div id="pipeline-pinned-bar" class="pipeline-pinned-bar" hidden></div>
          <div id="slash-menu" class="slash-menu" hidden role="listbox"></div>
          <div id="mention-menu" class="mention-menu" hidden role="dialog" aria-label="Mention agents and projects"></div>
          <div id="pending-images" class="pending-images" hidden></div>
          <textarea id="input" rows="1" placeholder="Message the agent…" aria-label="Message"></textarea>
          <div class="composer-toolbar">
            <div class="composer-controls">
              <button id="attach" type="button" class="toolbar-icon-btn" hidden title="Attach image" aria-label="Attach image">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16.5 6v11.5a4 4 0 0 1-8 0V5a2.5 2.5 0 0 1 5 0v10.5a1 1 0 0 1-2 0V6h-1.5v9.5a2.5 2.5 0 0 0 5 0V5a4 4 0 0 0-8 0v12.5a5.5 5.5 0 0 0 11 0V6z"/></svg>
              </button>
              <input id="file-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden>
              <button id="slash-trigger" type="button" class="toolbar-icon-btn" hidden title="Slash commands" aria-label="Slash commands">/</button>
              <div id="config-controls" class="config-controls"></div>
            </div>
            <div class="composer-actions">
              <button id="send-stop" type="button" class="send-stop-btn" aria-label="Send" title="Send">
                <svg class="icon-send" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.01 21 23 12 2.01 3 2 10l15 2-15 2z"/></svg>
                <svg class="icon-stop" viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/></svg>
              </button>
            </div>
          </div>
        </div>
      </footer>
    </div>
    <aside id="dispatch-drawer" class="dispatch-drawer" hidden aria-label="Workers">
      <div class="dispatch-drawer-header">
        <span id="dispatch-title" class="dispatch-drawer-title">Workers</span>
        <span id="dispatch-counts" class="dispatch-counts"></span>
        <button id="dispatch-close" type="button" class="artifact-btn artifact-close-btn" title="Close" aria-label="Close">×</button>
      </div>
      <div class="dispatch-body">
        <div id="dispatch-list" class="dispatch-list"></div>
        <div id="dispatch-detail" class="dispatch-detail" hidden>
          <div class="dispatch-detail-header">
            <span id="dispatch-detail-name" class="dispatch-detail-name"></span>
            <div class="dispatch-detail-actions">
              <button id="dispatch-open" type="button" class="artifact-btn">Open terminal</button>
              <button id="dispatch-preview" type="button" class="artifact-btn" hidden>Preview session</button>
              <button id="dispatch-refresh" type="button" class="artifact-btn">Refresh</button>
              <button id="dispatch-stop" type="button" class="artifact-btn">Stop</button>
            </div>
          </div>
          <div id="dispatch-output-row" class="dispatch-output-row" hidden>
            <span id="dispatch-output-name" class="dispatch-output-name"></span>
            <div class="dispatch-output-actions">
              <button id="dispatch-output-open" type="button" class="artifact-btn">Open file</button>
              <button id="dispatch-output-cite" type="button" class="artifact-btn">Cite</button>
            </div>
          </div>
          <pre id="dispatch-screen" class="dispatch-screen"></pre>
          <div id="dispatch-input-row" class="dispatch-input-row">
            <input id="dispatch-input" type="text" placeholder="Message worker…">
            <button id="dispatch-send" type="button" class="artifact-btn">Send</button>
          </div>
          <div id="dispatch-notice" class="dispatch-notice" hidden></div>
        </div>
      </div>
    </aside>
    <div id="artifact-resizer" class="artifact-resizer" hidden role="separator" aria-orientation="vertical"></div>
    <aside id="artifact-drawer" class="artifact-drawer" hidden aria-label="Artifact preview">
      <div class="artifact-drawer-header">
        <div class="artifact-drawer-title-wrap">
          <span id="artifact-drawer-badge" class="artifact-type-badge"></span>
          <select id="artifact-select" class="artifact-select" aria-label="Select artifact"></select>
        </div>
        <div class="artifact-drawer-controls">
          <div class="artifact-mode-group" role="group">
            <button id="artifact-mode-preview" type="button" class="artifact-btn active" data-mode="preview">Preview</button>
            <button id="artifact-mode-source" type="button" class="artifact-btn" data-mode="source">Source</button>
          </div>
          <div id="artifact-zoom-group" class="artifact-zoom-group">
            <button id="artifact-zoom-out" type="button" class="artifact-btn" title="Zoom out">−</button>
            <button id="artifact-zoom-reset" type="button" class="artifact-btn" title="Reset zoom">100%</button>
            <button id="artifact-zoom-in" type="button" class="artifact-btn" title="Zoom in">+</button>
          </div>
          <button id="artifact-copy" type="button" class="artifact-btn">Copy</button>
          <button id="artifact-export-svg" type="button" class="artifact-btn" hidden>SVG</button>
          <button id="artifact-export-png" type="button" class="artifact-btn">PNG</button>
          <button id="artifact-export-csv" type="button" class="artifact-btn" hidden>CSV</button>
          <button id="artifact-export-md" type="button" class="artifact-btn" hidden>MD</button>
          <button id="artifact-close" type="button" class="artifact-btn artifact-close-btn" title="Close" aria-label="Close">×</button>
        </div>
      </div>
      <div class="artifact-drawer-body">
        <div id="artifact-stage" class="artifact-stage"></div>
        <pre id="artifact-source" class="artifact-source" hidden><code id="artifact-source-code"></code></pre>
      </div>
    </aside>
  </div>
  <div id="image-lightbox" class="image-lightbox" hidden role="dialog" aria-modal="true">
    <img id="image-lightbox-img" alt="">
  </div>`;
