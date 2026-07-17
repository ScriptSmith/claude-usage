import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

const DEFAULT_UPDATE_INTERVAL = 10; // 10 minutes (stored as minutes in settings)
const TICK_INTERVAL = 60; // seconds; every countdown shown has minute granularity
const LOAD_DEBOUNCE_MS = 300; // coalesce bursts of session-state writes
const SESSION_STATE_PATH = GLib.build_filenamev([GLib.get_home_dir(), '.claude', 'session-state.json']);
const DEBUG = false; // Set to true to log API responses

const ClaudeUsageIndicator = GObject.registerClass(
class ClaudeUsageIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.0, 'Claude Usage');

        this._extension = extension;
        this._settings = extension.getSettings();
        this._usageData = null;
        this._sessionState = null;
        this._updateTimeoutId = null;
        this._countdownTimeoutId = null;
        this._fileMonitor = null;
        this._loadDebounceId = null;
        this._lastUpdated = null;
        this._lastError = null;

        // Create main box for the panel
        this._box = new St.BoxLayout({
            style_class: 'panel-status-menu-box claude-usage-box',
        });
        this.add_child(this._box);

        // Single panel label — everything goes in here, separated by spaces.
        // Per-segment colors are applied via Pango markup in _renderPanel().
        this._panelLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'claude-panel-label',
        });
        this._box.add_child(this._panelLabel);

        // Render state for the unified panel label.
        this._panelSessionText = '--%';
        this._panelSessionSeverity = null;
        this._panelWeeklyText = '--%';
        this._panelWeeklySeverity = null;
        this._panelScoped = [];
        this._panelTimeText = '--:--';
        this._scopedLimitKeys = null;
        this._scopedLimitRows = [];
        this._renderPanel();

        // Build popup menu
        this._buildMenu();

        // Menu contents refresh lazily on open; timers and file events only
        // touch the always-visible panel label while the menu is closed.
        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open) {
                this._updateDisplay();
                this._updateSessionDisplay();
            }
        });

        // HTTP session
        this._session = new Soup.Session();

        // Setup monitoring and load initial state
        this._setupSessionStateMonitor();
        this._loadSessionState();
        this._startUpdateLoop();

        // Fetch usage data if there's already an active session
        if (this._hasActiveSession()) {
            this._fetchUsageData();
        }
    }

    _buildMenu() {
        // Claude Code session section
        this._sessionStatusItem = new PopupMenu.PopupMenuItem('Claude Code: Inactive');
        this._sessionStatusItem.setSensitive(false);
        this.menu.addMenuItem(this._sessionStatusItem);

        this._sessionDurationItem = new PopupMenu.PopupMenuItem('Session: --');
        this._sessionDurationItem.setSensitive(false);
        this.menu.addMenuItem(this._sessionDurationItem);

        this._lastToolItem = new PopupMenu.PopupMenuItem('Last: --');
        this._lastToolItem.setSensitive(false);
        this._lastToolItem.label.add_style_class_name('claude-truncate-label');
        this._lastToolItem.label.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        this.menu.addMenuItem(this._lastToolItem);

        this._contextSizeItem = new PopupMenu.PopupMenuItem('Context: --');
        this._contextSizeItem.setSensitive(false);
        this.menu.addMenuItem(this._contextSizeItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Recent commands submenu
        this._recentCommandsMenu = new PopupMenu.PopupSubMenuMenuItem('Recent Commands');
        this.menu.addMenuItem(this._recentCommandsMenu);

        // All sessions submenu
        this._allSessionsMenu = new PopupMenu.PopupSubMenuMenuItem('All Sessions');
        this.menu.addMenuItem(this._allSessionsMenu);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // API Usage section header
        const usageHeader = new PopupMenu.PopupMenuItem('API Usage');
        usageHeader.setSensitive(false);
        usageHeader.label.add_style_class_name('popup-subtitle-menu-item');
        this.menu.addMenuItem(usageHeader);

        // Session details
        this._apiSessionMenuItem = new PopupMenu.PopupMenuItem('Session: --%');
        this._apiSessionMenuItem.setSensitive(false);
        this.menu.addMenuItem(this._apiSessionMenuItem);

        // Session reset time
        this._sessionResetMenuItem = new PopupMenu.PopupMenuItem('resets in --');
        this._sessionResetMenuItem.setSensitive(false);
        this._sessionResetMenuItem.add_style_class_name('claude-reset-item');
        this._sessionResetMenuItem.label.add_style_class_name('claude-reset-label');
        this.menu.addMenuItem(this._sessionResetMenuItem);

        // Session progress bar
        this._sessionProgressItem = new PopupMenu.PopupBaseMenuItem({ reactive: false });
        this._sessionProgressItem.add_style_class_name('claude-progress-item');
        this._sessionProgressContainer = new St.BoxLayout({
            style_class: 'claude-progress-container',
        });
        this._sessionProgressBar = new St.Widget({
            style_class: 'claude-progress-bar',
        });
        this._sessionProgressContainer.add_child(this._sessionProgressBar);
        this._sessionProgressItem.add_child(this._sessionProgressContainer);
        this.menu.addMenuItem(this._sessionProgressItem);

        // Weekly details
        this._weeklyMenuItem = new PopupMenu.PopupMenuItem('Weekly: --%');
        this._weeklyMenuItem.setSensitive(false);
        this.menu.addMenuItem(this._weeklyMenuItem);

        // Weekly reset time
        this._weeklyResetMenuItem = new PopupMenu.PopupMenuItem('resets in --');
        this._weeklyResetMenuItem.setSensitive(false);
        this._weeklyResetMenuItem.add_style_class_name('claude-reset-item');
        this._weeklyResetMenuItem.label.add_style_class_name('claude-reset-label');
        this.menu.addMenuItem(this._weeklyResetMenuItem);

        // Weekly progress bar
        this._weeklyProgressItem = new PopupMenu.PopupBaseMenuItem({ reactive: false });
        this._weeklyProgressItem.add_style_class_name('claude-progress-item');
        this._weeklyProgressContainer = new St.BoxLayout({
            style_class: 'claude-progress-container',
        });
        this._weeklyProgressBar = new St.Widget({
            style_class: 'claude-progress-bar',
        });
        this._weeklyProgressContainer.add_child(this._weeklyProgressBar);
        this._weeklyProgressItem.add_child(this._weeklyProgressContainer);
        this.menu.addMenuItem(this._weeklyProgressItem);

        // Model-scoped limits (e.g. a per-model weekly cap); rows are built
        // dynamically from the API response since the set of models varies.
        this._scopedLimitsSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._scopedLimitsSection);

        // Last updated
        this._lastUpdatedMenuItem = new PopupMenu.PopupMenuItem('Last updated: --');
        this._lastUpdatedMenuItem.setSensitive(false);
        this.menu.addMenuItem(this._lastUpdatedMenuItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Refresh button (doesn't close menu)
        const refreshItem = new PopupMenu.PopupMenuItem('Refresh');
        refreshItem.activate = (_event) => {
            this._fetchUsageData(true); // Force refresh even without active session
            this._loadSessionState();
            // Don't call parent activate, which would close the menu
        };
        this.menu.addMenuItem(refreshItem);

        // Settings button
        const settingsItem = new PopupMenu.PopupMenuItem('Settings');
        settingsItem.connect('activate', () => {
            this._extension.openPreferences();
        });
        this.menu.addMenuItem(settingsItem);
    }

    _setupSessionStateMonitor() {
        try {
            const file = Gio.File.new_for_path(SESSION_STATE_PATH);
            const parent = file.get_parent();

            // Ensure directory exists
            if (!parent.query_exists(null)) {
                return;
            }

            // Monitor the file for changes
            this._fileMonitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._fileMonitor.connect('changed', (monitor, file, otherFile, eventType) => {
                if (eventType === Gio.FileMonitorEvent.CHANGED ||
                    eventType === Gio.FileMonitorEvent.CREATED) {
                    this._queueLoadSessionState();
                }
            });
        } catch (e) {
            console.error('Claude Usage: Failed to setup session state monitor', e);
        }
    }

    // The hook script rewrites session-state.json on every tool event, which
    // can be several times per second during agentic runs; coalesce the reloads.
    _queueLoadSessionState() {
        if (this._loadDebounceId) {
            return;
        }
        this._loadDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LOAD_DEBOUNCE_MS, () => {
            this._loadDebounceId = null;
            this._loadSessionState();
            return GLib.SOURCE_REMOVE;
        });
    }

    _loadSessionState() {
        try {
            const file = Gio.File.new_for_path(SESSION_STATE_PATH);
            if (!file.query_exists(null)) {
                this._sessionState = null;
                this._updateSessionDisplay();
                return;
            }

            const hadActiveSession = this._hasActiveSession();
            const [success, contents] = file.load_contents(null);
            if (success) {
                const decoder = new TextDecoder('utf-8');
                this._sessionState = JSON.parse(decoder.decode(contents));
                this._updateSessionDisplay();

                // Fetch usage data when a session becomes active
                if (!hadActiveSession && this._hasActiveSession()) {
                    this._fetchUsageData();
                }
            }
        } catch (e) {
            console.error('Claude Usage: Failed to load session state', e);
            this._sessionState = null;
            this._updateSessionDisplay();
        }
    }

    _updateSessionDisplay() {
        this._updateSessionLabels();
        // The submenus are destroyed and rebuilt on refresh, so only do that
        // while the menu is visible; opening it triggers this refresh.
        if (this.menu.isOpen) {
            this._updateSessionMenus();
        }
    }

    _updateSessionLabels() {
        if (!this._sessionState || !this._sessionState.active_session) {
            // No active session
            this._sessionStatusItem.label.set_text('Claude Code: Inactive');
            this._sessionDurationItem.label.set_text('Session: --');
            this._lastToolItem.label.set_text('Last: --');
            this._contextSizeItem.label.set_text('Context: --');
            return;
        }

        const activeSession = this._sessionState.sessions[this._sessionState.active_session];
        if (!activeSession) {
            return;
        }

        const status = activeSession.status || 'idle';

        // Update menu items
        this._sessionStatusItem.label.set_text(`Claude Code: ${this._capitalizeFirst(status)}`);

        // Show last completed tool from recent_commands. Truncate so the
        // popup width doesn't blow out on long commands.
        const recentCommands = activeSession.recent_commands || [];
        let lastToolText = '--';
        if (recentCommands.length > 0) {
            const lastCmd = recentCommands[0];
            const desc = this._truncate(lastCmd.description || lastCmd.tool, 30);
            lastToolText = desc;
            if (lastCmd.duration_ms !== undefined) {
                lastToolText += ` (${this._formatMs(lastCmd.duration_ms)})`;
            }
        }
        this._lastToolItem.label.set_text(`Last: ${lastToolText}`);

        // Session duration
        if (activeSession.started_at) {
            const duration = this._formatDuration(activeSession.started_at);
            this._sessionDurationItem.label.set_text(`Session: ${duration}`);
        }

        // Context size
        if (activeSession.context && activeSession.context.estimated_tokens) {
            const tokens = activeSession.context.estimated_tokens;
            const msgs = activeSession.context.message_count || 0;
            this._contextSizeItem.label.set_text(
                `Context: ~${this._formatTokens(tokens)} tokens (${msgs} msgs)`
            );
        } else {
            this._contextSizeItem.label.set_text('Context: --');
        }
    }

    _updateSessionMenus() {
        const activeSession = this._sessionState?.sessions?.[this._sessionState?.active_session];
        const recentCommands = activeSession?.recent_commands || [];

        // Update recent commands
        this._recentCommandsMenu.menu.removeAll();

        if (recentCommands.length === 0) {
            const emptyItem = new PopupMenu.PopupMenuItem('No recent commands');
            emptyItem.setSensitive(false);
            this._recentCommandsMenu.menu.addMenuItem(emptyItem);
        } else {
            for (const cmd of recentCommands.slice(0, 5)) {
                let label = this._truncate(cmd.description || cmd.tool, 30);
                if (cmd.duration_ms !== undefined) {
                    label += ` (${this._formatMs(cmd.duration_ms)})`;
                }
                const item = new PopupMenu.PopupMenuItem(label);
                item.setSensitive(false);
                this._recentCommandsMenu.menu.addMenuItem(item);
            }
        }

        // Update all sessions submenu
        this._updateAllSessionsMenu();
    }

    _updateAllSessionsMenu() {
        this._allSessionsMenu.menu.removeAll();

        if (!this._sessionState || !this._sessionState.sessions) {
            const emptyItem = new PopupMenu.PopupMenuItem('No sessions');
            emptyItem.setSensitive(false);
            this._allSessionsMenu.menu.addMenuItem(emptyItem);
            return;
        }

        const sessions = this._sessionState.sessions;
        const sessionIds = Object.keys(sessions);
        const activeId = this._sessionState.active_session;

        if (sessionIds.length === 0) {
            const emptyItem = new PopupMenu.PopupMenuItem('No sessions');
            emptyItem.setSensitive(false);
            this._allSessionsMenu.menu.addMenuItem(emptyItem);
            return;
        }

        // Sort by last activity, most recent first
        sessionIds.sort((a, b) => {
            const aTime = sessions[a].last_activity || sessions[a].started_at || '';
            const bTime = sessions[b].last_activity || sessions[b].started_at || '';
            return bTime.localeCompare(aTime);
        });

        for (const sessionId of sessionIds) {
            const session = sessions[sessionId];
            const isActive = sessionId === activeId;
            const status = session.status || 'unknown';
            const shortId = sessionId.substring(0, 8);

            // Build session label
            let label = isActive ? `● ${shortId}` : `  ${shortId}`;
            label += ` - ${this._capitalizeFirst(status)}`;

            // Add working directory if available
            if (session.cwd) {
                const cwdName = session.cwd.split('/').pop() || session.cwd;
                label += ` (${cwdName})`;
            }

            // Add duration
            if (session.started_at) {
                label += ` - ${this._formatDuration(session.started_at)}`;
            }

            const item = new PopupMenu.PopupMenuItem(label);
            item.setSensitive(false);
            this._allSessionsMenu.menu.addMenuItem(item);
        }

        // Show count in submenu header
        const activeCount = sessionIds.filter(id =>
            sessions[id].status && sessions[id].status !== 'ended'
        ).length;
        this._allSessionsMenu.label.set_text(`All Sessions (${activeCount} active)`);
    }

    _capitalizeFirst(str) {
        if (!str) return '';
        return str.charAt(0).toUpperCase() + str.slice(1).replace(/_/g, ' ');
    }

    _renderPanel() {
        const parts = [];
        parts.push(this._colorize(`S: ${this._panelSessionText}`, this._panelSessionSeverity));
        parts.push(this._colorize(`W: ${this._panelWeeklyText}`, this._panelWeeklySeverity));
        for (const scoped of this._panelScoped ?? []) {
            parts.push(this._colorize(`${scoped.label}: ${scoped.text}`, scoped.severity));
        }
        parts.push(GLib.markup_escape_text(this._panelTimeText, -1));
        this._panelLabel.clutter_text.set_markup(parts.join('  '));
    }

    _colorize(text, severity) {
        const escaped = GLib.markup_escape_text(text, -1);
        if (severity === 'danger') {
            return `<span foreground="#e74c3c">${escaped}</span>`;
        }
        if (severity === 'warning') {
            return `<span foreground="#f5a623">${escaped}</span>`;
        }
        return escaped;
    }

    _severityFor(util) {
        if (util >= 90) return 'danger';
        if (util >= 75) return 'warning';
        return null;
    }

    _truncate(text, maxLength) {
        if (!text) return text;
        if (text.length <= maxLength) return text;
        // Trim the existing trailing "..." the hook appends before adding our own ellipsis.
        const trimmed = text.slice(0, maxLength).replace(/\.{2,3}$/, '');
        return `${trimmed}…`;
    }

    _formatDuration(isoDate) {
        try {
            const start = new Date(isoDate);
            const now = new Date();
            const diffMs = now - start;

            const minutes = Math.floor(diffMs / (1000 * 60));
            const hours = Math.floor(minutes / 60);

            if (hours > 0) {
                return `${hours}h ${minutes % 60}m`;
            } else {
                return `${minutes}m`;
            }
        } catch (e) {
            return '--';
        }
    }

    _formatAbsoluteDateTime(isoDate) {
        if (!isoDate) return '--';
        try {
            const date = new Date(isoDate);
            const now = new Date();

            const hours = date.getHours().toString().padStart(2, '0');
            const minutes = date.getMinutes().toString().padStart(2, '0');
            const time = `${hours}:${minutes}`;

            // If it's today, just show time
            if (date.toDateString() === now.toDateString()) {
                return time;
            }

            // Otherwise show day and time
            const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
            const dayName = days[date.getDay()];
            return `${dayName} ${time}`;
        } catch (e) {
            return '--';
        }
    }

    _formatMs(ms) {
        if (ms < 1000) {
            return `${ms}ms`;
        } else if (ms < 60000) {
            return `${(ms / 1000).toFixed(1)}s`;
        } else {
            return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
        }
    }

    _formatTokens(tokens) {
        if (tokens === undefined || tokens === null) return '--';
        if (tokens >= 1000000) {
            return `${(tokens / 1000000).toFixed(1)}M`;
        } else if (tokens >= 1000) {
            return `${(tokens / 1000).toFixed(1)}k`;
        }
        return tokens.toString();
    }

    _updateProgressBar(progressBar, percentage) {
        // Clamp percentage between 0 and 100
        const clamped = Math.max(0, Math.min(100, percentage));

        // Use fixed width matching CSS (200px container)
        const barWidth = Math.round(200 * clamped / 100);
        progressBar.set_width(barWidth);

        // Update color classes
        progressBar.remove_style_class_name('warning');
        progressBar.remove_style_class_name('danger');

        if (clamped >= 90) {
            progressBar.add_style_class_name('danger');
        } else if (clamped >= 75) {
            progressBar.add_style_class_name('warning');
        }
    }

    _startUpdateLoop() {
        // Fetch data based on configurable interval (stored in minutes)
        const intervalMinutes = this._settings.get_int('update-interval') || DEFAULT_UPDATE_INTERVAL;
        this._updateTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            intervalMinutes * 60,
            () => {
                this._fetchUsageData();
                return GLib.SOURCE_CONTINUE;
            }
        );

        // Refresh time-derived labels once a minute; every countdown shown has
        // minute granularity, and menu contents only rebuild while the menu is
        // open (see the open-state-changed handler).
        this._countdownTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            TICK_INTERVAL,
            () => {
                this._updateDisplay();
                this._updateSessionDisplay();
                return GLib.SOURCE_CONTINUE;
            }
        );
    }

    _hasActiveSession() {
        if (!this._sessionState || !this._sessionState.active_session) {
            return false;
        }
        const activeSession = this._sessionState.sessions?.[this._sessionState.active_session];
        return activeSession && activeSession.status !== 'ended';
    }

    _fetchUsageData(forceRefresh = false) {
        // Only fetch automatically if there's an active Claude Code session
        // Manual refresh (forceRefresh=true) bypasses this check
        if (!forceRefresh && !this._hasActiveSession()) {
            return;
        }

        const sessionKey = this._settings.get_string('session-key');
        const orgId = this._settings.get_string('organization-id');

        if (!sessionKey || !orgId) {
            this._panelSessionText = 'N/A';
            this._panelSessionSeverity = null;
            this._panelWeeklyText = 'N/A';
            this._panelWeeklySeverity = null;
            this._panelScoped = [];
            this._panelTimeText = 'Login';
            this._renderPanel();
            return;
        }

        const url = `https://claude.ai/api/organizations/${orgId}/usage`;
        const message = Soup.Message.new('GET', url);

        message.request_headers.append('Cookie', `sessionKey=${sessionKey}`);
        message.request_headers.append('User-Agent', 'Mozilla/5.0 (X11; Linux x86_64) GNOME Shell Extension');

        this._session.send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            null,
            (session, result) => {
                try {
                    const bytes = session.send_and_read_finish(result);

                    if (message.status_code !== 200) {
                        const errorMsg = `HTTP ${message.status_code}`;
                        console.error(`Claude Usage: ${errorMsg}`);
                        this._setError(errorMsg);
                        return;
                    }

                    const decoder = new TextDecoder('utf-8');
                    const text = decoder.decode(bytes.get_data());
                    this._usageData = JSON.parse(text);
                    if (DEBUG) {
                        console.log('Claude Usage API response:', text);
                    }
                    this._lastUpdated = new Date();
                    this._lastError = null;
                    this._updateDisplay();
                } catch (e) {
                    const errorMsg = e.message || 'Unknown error';
                    console.error('Claude Usage: Failed to fetch data', e);
                    this._setError(errorMsg);
                }
            }
        );
    }

    _setError(errorMsg) {
        this._lastError = errorMsg || 'Unknown error';
        this._panelSessionText = 'ERR';
        this._panelSessionSeverity = 'danger';
        this._panelWeeklyText = 'ERR';
        this._panelWeeklySeverity = 'danger';
        this._panelScoped = [];
        this._panelTimeText = '--:--';
        this._renderPanel();
        this._lastUpdatedMenuItem.label.set_text(`Error: ${this._lastError}`);
    }

    _updateDisplay() {
        if (!this._usageData) return;

        const sessionUtil = this._usageData.five_hour?.utilization ?? 0;
        const weeklyUtil = this._usageData.seven_day?.utilization ?? 0;
        const sessionResets = this._usageData.five_hour?.resets_at;

        const scopedLimits = this._getScopedLimits();

        // Update unified panel label state
        this._panelSessionText = `${Math.round(sessionUtil)}%`;
        this._panelSessionSeverity = this._severityFor(sessionUtil);
        this._panelWeeklyText = `${Math.round(weeklyUtil)}%`;
        this._panelWeeklySeverity = this._severityFor(weeklyUtil);
        this._panelScoped = scopedLimits.map(limit => {
            const util = limit.percent ?? 0;
            return {
                label: limit.scope.model.display_name.charAt(0).toUpperCase(),
                text: `${Math.round(util)}%`,
                severity: this._severityFor(util),
            };
        });
        this._panelTimeText = this._formatTimeRemaining(sessionResets);
        this._renderPanel();

        // Menu items are only visible while the menu is open; opening it
        // triggers this refresh (see the open-state-changed handler).
        if (this.menu.isOpen) {
            this._updateUsageMenuItems();
        }
    }

    _updateUsageMenuItems() {
        const sessionUtil = this._usageData.five_hour?.utilization ?? 0;
        const weeklyUtil = this._usageData.seven_day?.utilization ?? 0;
        const sessionResets = this._usageData.five_hour?.resets_at;
        const weeklyResets = this._usageData.seven_day?.resets_at;

        const sessionTime = this._formatTimeRemaining(sessionResets);
        const scopedLimits = this._getScopedLimits();

        // Update progress bars
        this._updateProgressBar(this._sessionProgressBar, sessionUtil);
        this._updateProgressBar(this._weeklyProgressBar, weeklyUtil);

        // Update menu items with reset times (relative and absolute)
        const sessionResetAbsolute = this._formatAbsoluteDateTime(sessionResets);
        const weeklyResetAbsolute = this._formatAbsoluteDateTime(weeklyResets);

        this._apiSessionMenuItem.label.set_text(`Session: ${Math.round(sessionUtil)}%`);
        this._sessionResetMenuItem.label.set_text(`resets in ${sessionTime} at ${sessionResetAbsolute}`);

        this._weeklyMenuItem.label.set_text(`Weekly: ${Math.round(weeklyUtil)}%`);
        this._weeklyResetMenuItem.label.set_text(`resets in ${this._formatTimeRemaining(weeklyResets)} at ${weeklyResetAbsolute}`);

        this._updateScopedLimitsDisplay(scopedLimits);

        // Update last updated timestamp
        if (this._lastUpdated) {
            const now = new Date();
            const diffMs = now - this._lastUpdated;
            const diffMins = Math.floor(diffMs / (1000 * 60));

            let updatedText;
            if (diffMins < 1) {
                updatedText = 'just now';
            } else if (diffMins === 1) {
                updatedText = '1 minute ago';
            } else if (diffMins < 60) {
                updatedText = `${diffMins} minutes ago`;
            } else {
                const hours = Math.floor(diffMins / 60);
                updatedText = hours === 1 ? '1 hour ago' : `${hours} hours ago`;
            }
            this._lastUpdatedMenuItem.label.set_text(`Last updated: ${updatedText}`);
        }
    }

    _getScopedLimits() {
        const limits = this._usageData?.limits;
        if (!Array.isArray(limits)) return [];
        return limits.filter(limit => limit?.scope?.model?.display_name);
    }

    _updateScopedLimitsDisplay(scopedLimits) {
        // Only rebuild the menu rows when the set of scoped limits changes;
        // this method can run repeatedly while the menu is open.
        const keys = scopedLimits
            .map(limit => `${limit.kind}:${limit.scope.model.display_name}`)
            .join('\n');
        if (keys !== this._scopedLimitKeys) {
            this._scopedLimitKeys = keys;
            this._scopedLimitsSection.removeAll();
            this._scopedLimitRows = [];

            for (const _limit of scopedLimits) {
                const usageItem = new PopupMenu.PopupMenuItem('');
                usageItem.setSensitive(false);
                this._scopedLimitsSection.addMenuItem(usageItem);

                const resetItem = new PopupMenu.PopupMenuItem('');
                resetItem.setSensitive(false);
                resetItem.add_style_class_name('claude-reset-item');
                resetItem.label.add_style_class_name('claude-reset-label');
                this._scopedLimitsSection.addMenuItem(resetItem);

                const progressItem = new PopupMenu.PopupBaseMenuItem({ reactive: false });
                progressItem.add_style_class_name('claude-progress-item');
                const container = new St.BoxLayout({
                    style_class: 'claude-progress-container',
                });
                const bar = new St.Widget({
                    style_class: 'claude-progress-bar',
                });
                container.add_child(bar);
                progressItem.add_child(container);
                this._scopedLimitsSection.addMenuItem(progressItem);

                this._scopedLimitRows.push({ usageItem, resetItem, bar });
            }
        }

        scopedLimits.forEach((limit, i) => {
            const row = this._scopedLimitRows[i];
            const util = limit.percent ?? 0;
            const name = limit.scope.model.display_name;
            const groupLabel = limit.group ? ` (${limit.group})` : '';
            row.usageItem.label.set_text(`${name}${groupLabel}: ${Math.round(util)}%`);
            row.resetItem.label.set_text(
                `resets in ${this._formatTimeRemaining(limit.resets_at)} at ${this._formatAbsoluteDateTime(limit.resets_at)}`
            );
            this._updateProgressBar(row.bar, util);
        });
    }

    _formatTimeRemaining(isoDate) {
        if (!isoDate) return '--:--';

        const resetDate = new Date(isoDate);
        const now = new Date();
        const diff = resetDate - now;

        if (diff <= 0) return 'Now';

        const hours = Math.floor(diff / (1000 * 60 * 60));
        const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));

        if (hours >= 24) {
            const days = Math.floor(hours / 24);
            const remainingHours = hours % 24;
            return `${days}d ${remainingHours}h`;
        } else if (hours > 0) {
            return `${hours}h ${minutes}m`;
        } else {
            return `${minutes}m`;
        }
    }

    destroy() {
        if (this._updateTimeoutId) {
            GLib.source_remove(this._updateTimeoutId);
            this._updateTimeoutId = null;
        }
        if (this._countdownTimeoutId) {
            GLib.source_remove(this._countdownTimeoutId);
            this._countdownTimeoutId = null;
        }
        if (this._fileMonitor) {
            this._fileMonitor.cancel();
            this._fileMonitor = null;
        }
        if (this._loadDebounceId) {
            GLib.source_remove(this._loadDebounceId);
            this._loadDebounceId = null;
        }
        super.destroy();
    }
});

export default class ClaudeUsageExtension extends Extension {
    enable() {
        this._indicator = new ClaudeUsageIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
