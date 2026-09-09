import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import { readOAuthToken } from './credentials.js';

const DEFAULT_UPDATE_INTERVAL = 10; // 10 minutes (stored as minutes in settings)
const COUNTDOWN_INTERVAL = 1; // 1 second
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
        this._sessionLoadTimeoutId = null;
        this._lastUpdated = null;
        this._extraUsageItems = [];
        this._lastError = null;
        this._rateLimitedUntil = null;

        // Create main box for the panel
        this._box = new St.BoxLayout({
            style_class: 'panel-status-menu-box claude-usage-box',
        });
        this.add_child(this._box);

        // Status label (single word: Thinking, Running, Ready, or empty)
        this._statusLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'claude-status',
            style: 'font-size: 11px; margin-right: 8px;',
        });
        this._box.add_child(this._statusLabel);

        // Session usage display
        this._sessionLabel = new St.Label({
            text: 'S: --%',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'claude-session-usage',
            style: 'font-size: 11px; margin-right: 8px;',
        });
        this._box.add_child(this._sessionLabel);

        // Weekly usage display
        this._weeklyLabel = new St.Label({
            text: 'W: --%',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'claude-weekly-usage',
            style: 'font-size: 11px; margin-right: 8px;',
        });
        this._box.add_child(this._weeklyLabel);

        // Time remaining display
        this._timeLabel = new St.Label({
            text: '--:--',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'claude-time-remaining',
            style: 'font-size: 11px;',
        });
        this._box.add_child(this._timeLabel);

        // Build popup menu
        this._buildMenu();

        // HTTP session
        this._session = new Soup.Session();

        // Setup monitoring and load initial state
        this._setupSessionStateMonitor();
        this._loadSessionState();
        this._startUpdateLoop();

        // Switching source must clear the cooldown from the previous endpoint
        // so the new one isn't blocked by a stale rate-limit deadline.
        this._sourceChangedId = this._settings.connect('changed::usage-source', () => {
            this._rateLimitedUntil = null;
            this._fetchUsageData(true);
        });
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
                    eventType === Gio.FileMonitorEvent.CREATED ||
                    eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
                    eventType === Gio.FileMonitorEvent.RENAMED ||
                    eventType === Gio.FileMonitorEvent.MOVED_IN) {
                    this._queueSessionStateLoad();
                }
            });
        } catch (e) {
            console.error('Claude Usage: Failed to setup session state monitor', e);
        }
    }

    // One write arrives as a burst of events; coalesce them into a single read.
    _queueSessionStateLoad() {
        if (this._sessionLoadTimeoutId) {
            return;
        }

        this._sessionLoadTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._sessionLoadTimeoutId = null;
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
                const text = decoder.decode(contents).trim();
                if (!text) {
                    return;
                }

                this._sessionState = JSON.parse(text);
                this._updateSessionDisplay();

                // Fetch usage data when a session becomes active
                if (!hadActiveSession && this._hasActiveSession()) {
                    this._fetchUsageData();
                }
            }
        } catch (e) {
            // A half-written file parses as garbage; keep the last good state
            // and wait for the event that follows the completed write.
            if (e instanceof SyntaxError) {
                return;
            }

            console.error('Claude Usage: Failed to load session state', e);
            this._sessionState = null;
            this._updateSessionDisplay();
        }
    }

    _updateSessionDisplay() {
        if (!this._sessionState || !this._sessionState.active_session) {
            // No active session
            this._statusLabel.set_text('');
            this._sessionStatusItem.label.set_text('Claude Code: Inactive');
            this._sessionDurationItem.label.set_text('Session: --');
            this._lastToolItem.label.set_text('Last: --');
            this._contextSizeItem.label.set_text('Context: --');
            return;
        }

        const activeSession = this._sessionState.sessions[this._sessionState.active_session];
        if (!activeSession) {
            this._statusLabel.set_text('');
            return;
        }

        const status = activeSession.status || 'idle';

        // Single-word status for the panel
        let statusText = '';

        switch (status) {
            case 'thinking':
                statusText = 'Thinking';
                break;
            case 'running_tool':
                statusText = 'Running';
                break;
            case 'active':
            case 'idle':
                statusText = 'Ready';
                break;
            case 'ended':
                statusText = '';
                break;
            default:
                statusText = '';
        }

        this._statusLabel.set_text(statusText);

        // Update menu items
        this._sessionStatusItem.label.set_text(`Claude Code: ${this._capitalizeFirst(status)}`);

        // Show last completed tool from recent_commands
        const recentCommands = activeSession.recent_commands || [];
        let lastToolText = '--';
        if (recentCommands.length > 0) {
            const lastCmd = recentCommands[0];
            lastToolText = lastCmd.description || lastCmd.tool;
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

        // Update recent commands
        this._recentCommandsMenu.menu.removeAll();

        if (recentCommands.length === 0) {
            const emptyItem = new PopupMenu.PopupMenuItem('No recent commands');
            emptyItem.setSensitive(false);
            this._recentCommandsMenu.menu.addMenuItem(emptyItem);
        } else {
            for (const cmd of recentCommands.slice(0, 5)) {
                let label = cmd.description || cmd.tool;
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

        // Update countdown and session display every second
        this._countdownTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            COUNTDOWN_INTERVAL,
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

        // Respect Retry-After from a previous 429
        if (this._rateLimitedUntil && new Date() < this._rateLimitedUntil) {
            return;
        }

        const token = readOAuthToken();

        if (!token) {
            this._sessionLabel.set_text('S: N/A');
            this._weeklyLabel.set_text('W: N/A');
            this._timeLabel.set_text('Login');
            return;
        }

        // 0 = oauth (default), 1 = probe
        const source = this._settings.get_enum('usage-source');
        if (source === 1) {
            this._fetchViaProbe(token);
        } else {
            this._fetchViaOauth(token);
        }
    }

    _fetchViaOauth(token) {
        const url = 'https://api.anthropic.com/api/oauth/usage';
        const message = Soup.Message.new('GET', url);
        message.request_headers.append('Authorization', `Bearer ${token}`);
        message.request_headers.append('anthropic-beta', 'oauth-2025-04-20');

        this._session.send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            null,
            (session, result) => {
                try {
                    const bytes = session.send_and_read_finish(result);
                    if (this._handleHttpError(message)) return;

                    const decoder = new TextDecoder('utf-8');
                    const text = decoder.decode(bytes.get_data());
                    if (DEBUG) console.log('Claude Usage OAuth response:', text);
                    this._onUsageData(JSON.parse(text));
                } catch (e) {
                    console.error('Claude Usage: Failed to fetch data', e);
                    this._setError(e.message || 'Unknown error');
                }
            }
        );
    }

    _fetchViaProbe(token) {
        const url = 'https://api.anthropic.com/v1/messages';
        const body = JSON.stringify({
            model: 'claude-haiku-4-5',
            max_tokens: 1,
            // OAuth tokens require the Claude Code system prompt or the
            // request is rejected. Keep the prompt input trivially small.
            system: "You are Claude Code, Anthropic's official CLI for Claude.",
            messages: [{ role: 'user', content: 'x' }],
        });

        const message = Soup.Message.new('POST', url);
        message.request_headers.append('Authorization', `Bearer ${token}`);
        message.request_headers.append('anthropic-beta', 'oauth-2025-04-20');
        message.request_headers.append('anthropic-version', '2023-06-01');
        message.set_request_body_from_bytes(
            'application/json',
            GLib.Bytes.new(new TextEncoder().encode(body))
        );

        this._session.send_and_read_async(
            message,
            GLib.PRIORITY_DEFAULT,
            null,
            (session, result) => {
                try {
                    session.send_and_read_finish(result);
                    if (this._handleHttpError(message)) return;

                    const data = this._parseUnifiedRatelimitHeaders(message.response_headers);
                    if (!data.five_hour && !data.seven_day) {
                        this._setError('Probe returned no usage headers');
                        return;
                    }
                    if (DEBUG) console.log('Claude Usage probe headers parsed:', JSON.stringify(data));
                    this._onUsageData(data);
                } catch (e) {
                    console.error('Claude Usage: Failed to probe', e);
                    this._setError(e.message || 'Unknown error');
                }
            }
        );
    }

    _parseUnifiedRatelimitHeaders(headers) {
        const data = {};
        const get = (k) => headers.get_one(`anthropic-ratelimit-unified-${k}`);
        const buildBucket = (utilKey, resetKey) => {
            const util = get(utilKey);
            const reset = get(resetKey);
            if (util === null || reset === null) return undefined;
            return {
                utilization: parseFloat(util) * 100,
                resets_at: new Date(parseInt(reset, 10) * 1000).toISOString(),
            };
        };
        const fiveHour = buildBucket('5h-utilization', '5h-reset');
        const sevenDay = buildBucket('7d-utilization', '7d-reset');
        if (fiveHour) data.five_hour = fiveHour;
        if (sevenDay) data.seven_day = sevenDay;
        return data;
    }

    _handleHttpError(message) {
        if (message.status_code === 429) {
            const retryAfter = message.response_headers.get_one('retry-after');
            const seconds = retryAfter ? parseInt(retryAfter, 10) : 300;
            this._rateLimitedUntil = new Date(Date.now() + seconds * 1000);
            const h = this._rateLimitedUntil.getHours().toString().padStart(2, '0');
            const m = this._rateLimitedUntil.getMinutes().toString().padStart(2, '0');
            const errorMsg = `Rate limited until ${h}:${m}`;
            console.error(`Claude Usage: ${errorMsg}`);
            this._setError(errorMsg);
            return true;
        }
        if (message.status_code !== 200) {
            const errorMsg = message.status_code === 401
                ? 'Token expired — run `claude auth login`'
                : `HTTP ${message.status_code}`;
            console.error(`Claude Usage: ${errorMsg}`);
            this._setError(errorMsg);
            return true;
        }
        return false;
    }

    _onUsageData(data) {
        this._rateLimitedUntil = null;
        this._usageData = data;
        this._lastUpdated = new Date();
        this._lastError = null;
        this._updateDisplay();
    }

    _setError(errorMsg) {
        this._lastError = errorMsg || 'Unknown error';
        this._sessionLabel.set_text('S: ERR');
        this._weeklyLabel.set_text('W: ERR');
        this._timeLabel.set_text('--:--');
        this._lastUpdatedMenuItem.label.set_text(`Error: ${this._lastError}`);
    }

    _updateDisplay() {
        if (!this._usageData) return;

        const sessionUtil = this._usageData.five_hour?.utilization ?? 0;
        const weeklyUtil = this._usageData.seven_day?.utilization ?? 0;
        const sessionResets = this._usageData.five_hour?.resets_at;
        const weeklyResets = this._usageData.seven_day?.resets_at;

        // Update panel labels
        this._sessionLabel.set_text(`S: ${Math.round(sessionUtil)}%`);
        this._weeklyLabel.set_text(`W: ${Math.round(weeklyUtil)}%`);

        // Color coding based on usage
        this._sessionLabel.remove_style_class_name('warning');
        this._sessionLabel.remove_style_class_name('danger');
        this._weeklyLabel.remove_style_class_name('warning');
        this._weeklyLabel.remove_style_class_name('danger');

        if (sessionUtil >= 90) {
            this._sessionLabel.add_style_class_name('danger');
        } else if (sessionUtil >= 75) {
            this._sessionLabel.add_style_class_name('warning');
        }

        if (weeklyUtil >= 90) {
            this._weeklyLabel.add_style_class_name('danger');
        } else if (weeklyUtil >= 75) {
            this._weeklyLabel.add_style_class_name('warning');
        }

        // Update progress bars
        this._updateProgressBar(this._sessionProgressBar, sessionUtil);
        this._updateProgressBar(this._weeklyProgressBar, weeklyUtil);

        // Show time until session reset (shorter window = more urgent)
        const sessionTime = this._formatTimeRemaining(sessionResets);
        this._timeLabel.set_text(sessionTime);

        // Update menu items with reset times (relative and absolute)
        const sessionResetAbsolute = this._formatAbsoluteDateTime(sessionResets);
        const weeklyResetAbsolute = this._formatAbsoluteDateTime(weeklyResets);

        this._apiSessionMenuItem.label.set_text(`Session: ${Math.round(sessionUtil)}%`);
        this._sessionResetMenuItem.label.set_text(`resets in ${sessionTime} at ${sessionResetAbsolute}`);

        this._weeklyMenuItem.label.set_text(`Weekly: ${Math.round(weeklyUtil)}%`);
        this._weeklyResetMenuItem.label.set_text(`resets in ${this._formatTimeRemaining(weeklyResets)} at ${weeklyResetAbsolute}`);

        // Rebuild dynamic items for extra usage types
        for (const item of this._extraUsageItems)
            item.destroy();
        this._extraUsageItems = [];

        const USAGE_NAMES = {
            seven_day_opus: 'Opus (7-day)',
            seven_day_sonnet: 'Sonnet (7-day)',
            seven_day_cowork: 'Claude Cowork (7-day)',
            seven_day_oauth_apps: 'OAuth Apps (7-day)',
            seven_day_omelette: 'Claude Design (7-day)',
            tangelo: 'Tangelo',
            iguana_necktie: 'Iguana Necktie',
            omelette_promotional: 'Claude Design Promo',
        };
        const SKIP_KEYS = new Set(['five_hour', 'seven_day', 'extra_usage']);
        const insertPos = this.menu._getMenuItems().indexOf(this._lastUpdatedMenuItem);

        for (const [key, data] of Object.entries(this._usageData)) {
            if (SKIP_KEYS.has(key) || !data || data.utilization === null || data.utilization === undefined)
                continue;
            const name = USAGE_NAMES[key] ?? key.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
            const item = new PopupMenu.PopupMenuItem(`${name}: ${Math.round(data.utilization)}%`);
            item.setSensitive(false);
            this.menu.addMenuItem(item, insertPos + this._extraUsageItems.length);
            this._extraUsageItems.push(item);
        }

        const extra = this._usageData.extra_usage;
        if (extra?.is_enabled && extra.utilization !== null) {
            const item = new PopupMenu.PopupMenuItem(
                `Extra: ${Math.round(extra.utilization)}% (${extra.used_credits}/${extra.monthly_limit} ${extra.currency})`
            );
            item.setSensitive(false);
            this.menu.addMenuItem(item, insertPos + this._extraUsageItems.length);
            this._extraUsageItems.push(item);
        }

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
        if (this._sessionLoadTimeoutId) {
            GLib.source_remove(this._sessionLoadTimeoutId);
            this._sessionLoadTimeoutId = null;
        }
        if (this._fileMonitor) {
            this._fileMonitor.cancel();
            this._fileMonitor = null;
        }
        if (this._sourceChangedId) {
            this._settings.disconnect(this._sourceChangedId);
            this._sourceChangedId = null;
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
