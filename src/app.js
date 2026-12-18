//load libraries
const {
    app,
    BrowserWindow,
    ipcMain,
    screen,
    shell,
    dialog,
    Tray,
    Menu,
    powerMonitor,
    Notification,
    globalShortcut,
    systemPreferences
} = require('electron');

const {isScr} = require('./build-mode');
const launchArguments = require('./launch-arguments').normalizeLaunchArguments(process.argv);
const windowsPreview = require('./windows-preview').parsePreviewArguments(launchArguments);

if (!isScr && !windowsPreview.requested && !app.requestSingleInstanceLock()) {
    app.quit();
    return;
}

// Mute output without changing media elements or their visible volume controls.
app.on('web-contents-created', (event, contents) => {
    contents.setAudioMuted(true);
});

if (!isScr && !windowsPreview.requested) {
    app.on('second-instance', (event, argv) => {
        startupReady.then(() => createConfigWindow(argv));
    });
}

const {exec} = require('child_process');
const {dismissStartMenu} = require('./start-menu');
const videos = require("../videos.json");
const videosById = new Map(videos.map(video => [video.id, video]));
const {createPersistentSettings} = require('./settings-persistence');
const {exportSettings, importSettings} = require('./settings-transfer');
const store = createPersistentSettings(require('path').join(app.getPath('userData'), 'config.json'), {
    report: (message, error) => {
        console.error(message, error);
        app.whenReady().then(() => dialog.showMessageBox({
            type: 'warning',
            title: 'Aerial settings',
            message,
            detail: `Error: ${error.code || error.message}`
        })).catch(console.error);
    }
});

// Synchronous IPC preserves the existing settings API; these handlers only use memory.
ipcMain.on('settings-read', event => {
    event.returnValue = store.store;
});
ipcMain.on('system-language', event => {
    event.returnValue = app.getPreferredSystemLanguages();
});
ipcMain.on('settings-write', (event, changes) => {
    try {
        store.set(changes);
        event.returnValue = {ok: true};
    } catch (error) {
        event.returnValue = {error: error.message};
    }
});

let settingsQuitReady = false;
let settingsQuitting = false;
app.on('before-quit', event => {
    if (settingsQuitReady) {
        return;
    }
    event.preventDefault();
    if (settingsQuitting) {
        return;
    }
    settingsQuitting = true;
    Promise.race([
        store.flush(),
        new Promise(resolve => setTimeout(() => resolve(false), 3000))
    ]).then(saved => {
        if (!saved) {
            console.error('Aerial is exiting with unsaved settings. The previous config was preserved.');
        }
    }).finally(() => {
        settingsQuitReady = true;
        app.quit();
    });
});
const {downloadFile} = require('./download');
const fs = require('fs');
const path = require("path");
const {createCompatibilityPlayer, convertedPath, deleteConvertedOriginal} = require('./playback');
const {getVideoSources} = require('./video-sources');
const {isDisplayRequired} = require('./display-power');
const {isFullscreenAppActive} = require('./fullscreen-app');
const compatibleSource = createCompatibilityPlayer(() => path.join(store.get('cachePath'), 'converted'));
const AutoLaunch = require('auto-launch');
let autoLauncher = new AutoLaunch({
    name: 'Aerial',
});
const SunCalc = require('suncalc');

//initialize variables
let screens = [];
let configWindow = null;
let screenIds = [];
let nq = false;
let cachePath = store.get('cachePath') ?? path.join(app.getPath('userData'), "videos");
let downloading = false;
let allowedVideos = store.get("allowedVideos");
let previouslyPlayed = [];
const monitorPlayback = new Map();
let currentlyPlaying = '';
let preview = false;
let suspend = false;
let suspendCountdown;
let isComputerSleeping = false;
let isComputerSuspendedOrLocked = false;
let lockRequested = false;
let startTime = new Date();
let tod = {"day": [], "night": [], "twilight": [], "none": []};
let astronomy = {
    "sunrise": undefined,
    "sunset": undefined,
    "moonrise": undefined,
    "moonset": undefined,
    "calculated": false
};
//window creation code
function createConfigWindow(argv) {
    if (argv) {
        argv = require('./launch-arguments').normalizeLaunchArguments(argv);
    }
    if (configWindow && !configWindow.isDestroyed()) {
        if (configWindow.isMinimized()) {
            configWindow.restore();
        }
        configWindow.show();
        configWindow.focus();
        return;
    }
    let win = new BrowserWindow({
        width: 1280,
        height: 800,
        backgroundMaterial: 'acrylic',
        webPreferences: {
            // Let video fullscreen fill this window without moving or resizing it.
            disableHtmlFullscreenWindowResize: true,
            nodeIntegration: false,
            contextIsolation: true,
            enableRemoteModule: false,
            sandbox: false,
            preload: path.join(__dirname, "preload.mjs")
        },
        minWidth: 800,
        minHeight: 600,
        resizable: true,
        icon: path.join(__dirname, '..', 'images', 'icon', 'icon.ico')
    });
    configWindow = win;
    win.loadFile('web/config/index.html');
    const updateAccent = (event, color) => {
        if (win && !win.isDestroyed()) {
            win.webContents.send('configAccentChanged', color);
        }
    };
    systemPreferences.on('accent-color-changed', updateAccent);
    win.on('closed', function () {
        systemPreferences.removeListener('accent-color-changed', updateAccent);
        configWindow = null;
        screens = screens.filter(screenWindow => screenWindow !== win);
        win = null;
    });
    if (argv) {
        if (argv.includes("/dt")) {
            win.webContents.openDevTools();
        }
    }
    if (argv) {
        if (argv.includes("/w") || argv.includes("/u")) {
            setTimeout(() => {
                if (win && !win.isDestroyed()) {
                    if (argv.includes("/w")) {
                        win.webContents.send('showWelcome');
                    } else {
                        win.webContents.send('showUpdated', app.getVersion());
                    }
                }
            }, 1500);
        }
    }
    win.webContents.setWindowOpenHandler(({url}) => {
        shell.openExternal(url);
        return {action: 'deny'};
    });
    screens.push(win);
}

function createSSWindow(argv) {
    switch (argv) {
        case undefined:
            break
        default: {
            if (!argv.includes("/nq")) {
                nq = false;
            }
        }
    }
    allowedVideos = store.get("allowedVideos");
    calculateAstronomy();
    previouslyPlayed = [];
    let displays = screen.getAllDisplays();
    store.set('numDisplays', displays.length);
    const mirror = displays.length > 1 && store.get('sameVideoOnScreens') === true
        && !store.get('onlyShowVideoOnPrimaryMonitor');
    const followers = new Set();
    const cursorDisplayId = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id;
    const startMenuDismissed = nq ? Promise.resolve() : dismissStartMenu().catch(() => {
        // A blocked or unavailable shell helper must not prevent the saver from starting.
    });
    for (let i = 0; i < displays.length; i++) {
        const showVideo = !store.get("onlyShowVideoOnPrimaryMonitor") || displays[i].id === screen.getPrimaryDisplay().id;
        let win = new BrowserWindow({
            width: displays[i].size.width,
            height: displays[i].size.height,
            webPreferences: {
                backgroundThrottling: false,
                additionalArguments: mirror ? [i === 0 ? '--aerial-leader' : '--aerial-follower'] : [],
                nodeIntegration: false,
                contextIsolation: true,
                enableRemoteModule: false,
                sandbox: false,
                preload: path.join(__dirname, "preload.mjs")
            },
            x: displays[i].bounds.x,
            y: displays[i].bounds.y,
            // Use explicit borderless monitor bounds instead of native fullscreen transitions.
            fullscreen: false,
            resizable: nq,
            thickFrame: nq,
            skipTaskbar: !nq,
            // Reveal the desktop during startup; the renderer turns black after the first transition.
            transparent: showVideo,
            backgroundColor: showVideo ? '#00000000' : '#000000',
            frame: nq,
            icon: path.join(__dirname, '..', 'images', 'icon', 'icon.ico'),
            show: false
        })
        if (mirror && i === 0) {
            // Only this session's first saver can drive the other video windows.
            win.webContents.ipc.on('syncVideo', (_, state) => {
                for (const follower of followers) {
                    if (!follower.isDestroyed()) follower.send('syncVideo', state);
                }
            });
        } else if (mirror) {
            followers.add(win.webContents);
        }
        if (!showVideo) {
            win.loadFile('web/black.html');
        } else {
            win.loadFile('web/screensaver.html');
        }
        win.on('closed', function () {
            win = null;
        });
        win.once('ready-to-show', async () => {
            await startMenuDismissed;
            if (!win || win.isDestroyed()) {
                return;
            }
            win.webContents.send('screenNumber', i);
            win.show();
            if (!nq) {
                // Apply full monitor bounds after Windows has placed the visible window.
                win.setBounds(displays[i].bounds);
                win.setAlwaysOnTop(true, 'screen-saver');
            }
            if (displays[i].id === cursorDisplayId) {
                win.focus();
            }
        })
        if (!nq) {
            win.setMenu(null);
            win.setAlwaysOnTop(true, "screen-saver");
        } else {
            win.frame = true;
        }
        screens.push(win);
        screenIds.push(displays[i].id);
    }
    startTime = new Date();
}

function createSSPWindow(argv, monitor = 0) {
    nq = true;
    allowedVideos = store.get("allowedVideos");
    previouslyPlayed = [];
    let displays = screen.getAllDisplays();
    const monitorIndex = Number.isInteger(monitor) && monitor >= 0 && monitor < displays.length ? monitor : 0;
    let win = new BrowserWindow({
        width: 1280,
        height: 720,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            enableRemoteModule: false,
            sandbox: false,
            preload: path.join(__dirname, "preload.mjs"),
            additionalArguments: ['--aerial-window-preview'],
        },
        frame: true,
        backgroundColor: '#000000',
        icon: path.join(__dirname, '..', 'images', 'icon', 'icon.ico'),
        show: false
    });
    let screenshotPending = false;
    win.webContents.on('before-input-event', async (event, input) => {
        if (input.type !== 'keyDown' || input.key.toLowerCase() !== 's' ||
            !input.control || !input.shift || input.alt || input.meta) {
            return;
        }
        event.preventDefault();
        if (input.isAutoRepeat || screenshotPending) {
            return;
        }
        screenshotPending = true;
        const previewWindow = win;
        try {
            const image = await previewWindow.webContents.capturePage();
            if (previewWindow.isDestroyed()) {
                return;
            }
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const {canceled, filePath} = await dialog.showSaveDialog(previewWindow, {
                title: 'Save preview screenshot',
                defaultPath: path.join(app.getPath('pictures'), `Aerial-${timestamp}.png`),
                filters: [{name: 'PNG image', extensions: ['png']}]
            });
            if (!canceled && filePath) {
                await fs.promises.writeFile(filePath, image.toPNG());
            }
        } catch (error) {
            console.error('Unable to save preview screenshot', error);
            dialog.showErrorBox('Unable to save screenshot', `Aerial could not save the preview screenshot.\n\n${error.message || error}`);
        } finally {
            screenshotPending = false;
        }
    });
    let startupFinished = false;
    let startupTimer;
    const failStartup = error => {
        if (startupFinished || !win || win.isDestroyed()) {
            return;
        }
        startupFinished = true;
        clearTimeout(startupTimer);
        console.error('Unable to open preview', error);
        win.destroy();
        dialog.showErrorBox('Unable to open preview', `Aerial could not load the preview.\n\n${error.message || error}`);
    };
    win.on('closed', function () {
        startupFinished = true;
        clearTimeout(startupTimer);
        screens = screens.filter(screenWindow => screenWindow !== win);
        nq = false;
        win = null;
        preview = false;
    });
    win.once('ready-to-show', () => {
        if (startupFinished || !win || win.isDestroyed()) {
            return;
        }
        startupFinished = true;
        clearTimeout(startupTimer);
        win.webContents.send('screenNumber', monitorIndex);
        win.show();
    })
    win.webContents.on('render-process-gone', (event, details) => {
        failStartup(new Error(`The preview renderer stopped (${details.reason}).`));
    });
    if (argv) {
        if (argv.includes("/dt")) {
            win.webContents.openDevTools();

        }
    }
    screens.push(win);
    preview = true;
    startupTimer = setTimeout(() => {
        failStartup(new Error('The preview did not become ready within 30 seconds.'));
    }, 30000);
    win.loadFile('web/screensaver.html').catch(failStartup);
}

function createEditWindow(argv) {
    let win = new BrowserWindow({
        width: 1000,
        height: 750,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            enableRemoteModule: false,
            sandbox: false,
            preload: path.join(__dirname, "preload.mjs")
        },
        icon: path.join(__dirname, '..', 'images', 'icon', 'icon.ico')
    });
    win.loadFile('web/video-info.html');
    win.on('closed', function () {
        win = null;
    });
    if (argv) {
        if (argv.includes("/dt")) {
            win.webContents.openDevTools();
        }
    }
    win.webContents.setWindowOpenHandler(({url}) => {
        shell.openExternal(url);
        return {action: 'deny'};
    });
    screens.push(win);
}

function createTrayWindow() {
    let trayWin = new BrowserWindow({
        width: 800, height: 600, center: true, minimizable: false, show: false,
        webPreferences: {
            nodeIntegration: false,
            webSecurity: true,
            sandbox: true,
        },
        icon: path.join(__dirname, '..', 'images', 'icon', 'icon.ico')
    });

    function newMenu(isSuspendChecked) {
        return Menu.buildFromTemplate([
            {
                label: "Open Config", click: (item, window, event) => {
                    createConfigWindow();
                }
            },
            {type: "separator"},
            {
                label: "Start Aerial", click: (item, window, event) => {
                    createSSWindow();
                }
            },
            {
                label: 'Suspend Aerial',
                type: "checkbox",
                checked: isSuspendChecked,
                click: (e) => {
                    suspend = e.checked;
                    clearTimeout(suspendCountdown);
                }
            },
            {
                label: 'Suspend for 1 hour',
                click: (e) => {
                    suspend = true;
                    clearTimeout(suspendCountdown);
                    trayWin.tray.setContextMenu(newMenu(true));
                    suspendCountdown = setTimeout(() => {
                        suspend = false;
                        trayWin.tray.setContextMenu(newMenu(false));
                    }, 1000 * 60 * 60);
                }
            },
            {
                label: 'Suspend for 3 hours',
                click: (e) => {
                    suspend = true;
                    clearTimeout(suspendCountdown);
                    trayWin.tray.setContextMenu(newMenu(true));
                    suspendCountdown = setTimeout(() => {
                        suspend = false;
                        trayWin.tray.setContextMenu(newMenu(false));
                    }, 1000 * 60 * 60 * 3);
                }
            },
            {type: "separator"},
            {
                label: "Exit Aerial", click: (item, window, event) => {
                    app.quit();
                }
            },
        ]);
    }

    trayWin.tray = new Tray(path.join(__dirname, '..', 'images', 'icon', 'icon.ico'));
    trayWin.tray.setContextMenu(newMenu(false));
    trayWin.tray.setToolTip("Aerial");
}

function createJSONConfigWindow() {
    let win = new BrowserWindow({
        width: 1920,
        height: 1080,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            enableRemoteModule: false,
            sandbox: false,
            preload: path.join(__dirname, "..", "tools", "json-editor", "preload.mjs")
        },
        icon: path.join(__dirname, '..', 'images', 'icon', 'icon.ico')
    });
    win.loadFile('tools/json-editor/index.html');
    win.on('closed', function () {
        win = null;
    });
}

//start up code
Menu.setApplicationMenu(null);
app.allowRendererProcessReuse = true
const startupReady = app.whenReady().then(startUp);

async function startUp() {
    const launchArguments = require('./launch-arguments').normalizeLaunchArguments(process.argv);
    const previewRequest = require('./windows-preview').parsePreviewArguments(launchArguments);
    if (previewRequest.requested && !previewRequest.handle) {
        app.quit();
        return;
    }
    const firstTime = !store.get("configured");
    const updated = !firstTime && store.get("version") !== app.getVersion();
    if (firstTime || updated) {
        await fs.promises.mkdir(path.join(app.getPath('userData'), 'videos', 'temp'), {recursive: true});
        setUpConfigFile();
    }
    calculateAstronomy();
    if (previewRequest.requested) {
        preview = true;
        nq = true;
        require('./windows-preview').startWindowsPreview({
            BrowserWindow, app, parentHandle: previewRequest.handle,
            onWindow: win => { screens.push(win); }
        });
        return;
    }
    if (isScr) {
        require('./scr-runtime-cache').scheduleRuntimeCleanup();
    }
    checkForUpdate();
    setupGlobalShortcut();
    store.set('numDisplays', screen.getAllDisplays().length);
    //configures Aerial to launch on startup
    if (!isScr && store.get('useTray') && app.isPackaged) {
        autoLauncher.enable();
    } else if (!isScr) {
        autoLauncher.disable();
    }
    //prevents quiting the app if wanted
    if (launchArguments.includes("/nq")) {
        nq = true;
    }
    const explicitConfig = launchArguments.some(argument => /^\/[cwu](?::|$)/i.test(argument));
    const configRequested = explicitConfig || (isScr && !launchArguments.some(argument => /^\/[stj](?::|$)/i.test(argument)));
    if (configRequested) {
        createConfigWindow(explicitConfig ? launchArguments : firstTime ? ['/w'] : updated ? ['/u'] : undefined);
    }
    await clearCacheTemp();
    pruneVideoCache();
    if (!configRequested) {
        if (launchArguments.includes("/s")) {
            createSSWindow(launchArguments);
        } else if (launchArguments.includes("/t")) {
            createSSPWindow(launchArguments);
        } else if (launchArguments.includes("/j")) {
            createJSONConfigWindow();
        } else {
            if (!isScr && store.get('useTray')) {
                createTrayWindow();
                if (firstTime) {
                    createConfigWindow(["/w"]);
                } else if (updated) {
                    createConfigWindow(["/u"]);
                }
            } else {
                createConfigWindow(firstTime ? ["/w"] : updated ? ["/u"] : undefined);
            }
        }
    }
    setTimeout(downloadVideos, 1500);
}

//loads the config file with the default setting if not set up already
function setUpConfigFile() {
    const snapshot = store.store;
    const settings = {
        get: key => snapshot[key],
        set: (key, value) => { snapshot[key] = value; }
    };
    //update video info
    if (!settings.get('allowedVideos')) {
        let allowedVideos = [];
        for (let i = 0; i < videos.length; i++) {
            allowedVideos.push(videos[i].id);
        }
        settings.set('allowedVideos', allowedVideos);
    }
    settings.set('downloadedVideos', settings.get('downloadedVideos') ?? []);
    settings.set('alwaysDownloadVideos', settings.get('alwaysDownloadVideos') ?? []);
    settings.set('neverDownloadVideos', settings.get('neverDownloadVideos') ?? []);
    settings.set('videoProfiles', settings.get('videoProfiles') ?? []);
    settings.set('customVideos', settings.get('customVideos') ?? []);

    //start up settings
    settings.set('useTray', settings.get('useTray') ?? true);
    settings.set('startAfter', settings.get('startAfter') ?? 10);
    settings.set('blankAfter', settings.get('blankScreen') === false ? 0 : settings.get('blankAfter') ?? 30);
    settings.set('sleepAfterBlankDelay', settings.get('sleepAfterBlankDelay') ?? 0);
    settings.set('sleepAfterBlank', settings.get('sleepAfterBlank') ?? true);
    // Retire the old blanking toggle after converting disabled choices to zero delays.
    settings.set('blankScreen', true);
    settings.set('lockAfterRun', settings.get('lockAfterRun') ?? false);
    settings.set('lockAfterRunAfter', settings.get('lockAfterRunAfter') ?? 15);
    settings.set('runOnBattery', settings.get('runOnBattery') ?? true);
    settings.set('QUNS_BUSY', settings.get('QUNS_BUSY') ?? false);
    settings.set('ES_DISPLAY_REQUIRED', settings.get('ES_DISPLAY_REQUIRED') ?? true);
    delete snapshot.updateAvailable;
    settings.set('enableGlobalShortcut', settings.get('enableGlobalShortcut') ?? true);
    settings.set('globalShortcutModifier1', settings.get('globalShortcutModifier1') ?? "Super");
    settings.set('globalShortcutModifier2', settings.get('globalShortcutModifier2') ?? "+Control");
    settings.set('globalShortcutKey', settings.get('globalShortcutKey') ?? "A");
    settings.set('wakeOnMouseMovement', settings.get('wakeOnMouseMovement') ?? true);
    settings.set('wakeOnMouseClick', settings.get('wakeOnMouseClick') ?? true);
    //playback settings
    settings.set('playbackSpeed', settings.get('playbackSpeed') ?? 1);
    settings.set('skipVideosWithKey', settings.get('skipVideosWithKey') ?? true);
    settings.set('skipKey', settings.get('skipKey') ?? "ArrowRight");
    settings.set('avoidDuplicateVideos', settings.get('avoidDuplicateVideos') ?? true);
    settings.set('videoFilters', settings.get('videoFilters') ?? [{
        name: 'blur',
        value: 0,
        min: 0,
        max: 100,
        suffix: "px",
        defaultValue: 0
    }, {name: 'brightness', value: 100, min: 0, max: 100, suffix: "%", defaultValue: 100}, {
        name: 'grayscale',
        value: 0,
        min: 0,
        max: 100,
        suffix: "%",
        defaultValue: 0
    }, {name: 'hue-rotate', value: 0, min: 0, max: 360, suffix: "deg", defaultValue: 0}, {
        name: 'invert',
        value: 0,
        min: 0,
        max: 100,
        suffix: "%",
        defaultValue: 0
    }, {name: 'saturate', value: 100, min: 0, max: 256, suffix: "%", defaultValue: 100}, {
        name: 'sepia',
        value: 0,
        min: 0,
        max: 100,
        suffix: "%",
        defaultValue: 0
    },]);
    settings.set('transitionType', settings.get("transitionType") ?? "dissolve");
    settings.set('transitionDirection', settings.get("transitionDirection") ?? "");
    settings.set('videoTransitionLength', settings.get('videoTransitionLength') ?? 2000);
    settings.set('easierTransitions', settings.get('easierTransitions') ?? false);
    settings.set('fillMode', settings.get('fillMode') ?? "stretch");
    settings.set('allowH265', settings.get('allowH265') ?? true);
    settings.set('allow4K', settings.get('allowH265') ? settings.get('allow4K') ?? true : false);
    settings.set('prefer4K240', settings.get('prefer4K240') ?? false);
    //1.2.0 changes the default transition length because of internal changes
    if (settings.get('videoTransitionLength') === 1000) {
        settings.set('videoTransitionLength', 2000);
    }
    //time & location settings
    settings.set('timeOfDay', settings.get('timeOfDay') ?? false);
    settings.set('dateTimeLanguage', settings.get('dateTimeLanguage') ?? 'system');
    settings.set('sunrise', settings.get('sunrise') ?? "06:00");
    settings.set('sunset', settings.get('sunset') ?? "18:00");
    settings.set('useLocationForSunrise', settings.get('useLocationForSunrise') ?? false);
    settings.set('latitude', settings.get('latitude') ?? "");
    settings.set('longitude', settings.get('longitude') ?? "");
    settings.set('astronomy', settings.get('astronomy') ?? astronomy)
    //multiscreen settings
    settings.set('sameVideoOnScreens', settings.get('sameVideoOnScreens') ?? false);
    settings.set('preventSameVideoOnScreens', settings.get('sameVideoOnScreens') ? false : (settings.get('preventSameVideoOnScreens') ?? true));
    settings.set('onlyShowVideoOnPrimaryMonitor', settings.get('onlyShowVideoOnPrimaryMonitor') ?? false);
    //cache settings
    settings.set('videoCache', settings.get('videoCache') ?? false);
    settings.set('videoCacheProfiles', settings.get('videoCacheProfiles') ?? false);
    settings.set('videoCacheSize', settings.get('videoCacheSize') ?? 0);
    settings.set('videoCacheRemoveUnallowed', settings.get('videoCacheRemoveUnallowed') ?? false);
    settings.set('cachePath', settings.get('cachePath') ?? cachePath);
    settings.set('prepareCompatibleVideos', settings.get('prepareCompatibleVideos') ?? false);
    settings.set('deleteOriginalsAfterConversion', settings.get('deleteOriginalsAfterConversion') ?? true);
    settings.set('immediatelyUpdateVideoCache', settings.get('immediatelyUpdateVideoCache') ?? true);
    //check for downloaded videos
    updateVideoCache();
    //text settings
    settings.set('textSizeUnit', settings.get('textSizeUnit') ?? (settings.get('textSize') == null ? 'vh' : 'vw'));
    settings.set('textStyle', require('../web/text-style').normalize(settings.get('textStyle')));
    settings.set('textFont', settings.get('textFont') ?? "Segoe UI");
    settings.set('textSize', settings.get('textSize') ?? "1.5");
    settings.set('textColor', settings.get('textColor') ?? "#ffffff");
    let displayText = settings.get('displayText');
    if (displayText) {
        if (!displayText.topleft[0]) {
            displayText = undefined;
        }
    }
    if (!displayText) {
        displayText = {
            'positionList': ["topleft", "topright", "bottomleft", "bottomright", "left", "right", "middle", "topmiddle", "bottommiddle", "random"]
        };
        displayText.positionList.forEach((position) => {
            displayText[position] = Array.from({length: 4}, () => ({
                type: "none",
                defaultFont: true
            }));
        });
        settings.set('displayText', displayText);
    }
    settings.set('randomSpeed', settings.get('randomSpeed') ?? 30);

    //config
    settings.set('version', app.getVersion());
    settings.set("configured", true);
    store.set(snapshot);
}

//setUpConfigFile();

ipcMain.handle('getConfigAccent', event => {
    if (event.sender !== configWindow?.webContents) {
        return null;
    }
    return systemPreferences.getAccentColor();
});

let scrUpdater;
function checkScrUpdate() {
    if (!scrUpdater) {
        app.setAppUserModelId('com.electron.aerial');
        scrUpdater = require('./scr-updates').createScrUpdater({
            app, Notification, openExternal: url => shell.openExternal(url),
            onState: state => {
                if (configWindow && !configWindow.isDestroyed()) {
                    configWindow.webContents.send('updateStatus', state);
                }
            }
        });
        const timer = setInterval(() => scrUpdater.check(), 6 * 60 * 60 * 1000);
        timer.unref();
    }
    return scrUpdater.check();
}

let applicationUpdater;
function checkForUpdate() {
    if (isScr) {
        return checkScrUpdate();
    }
    if (!applicationUpdater) {
        if (app.isPackaged) {
            app.setAppUserModelId('com.electron.aerial');
        }
        applicationUpdater = require('./updates').createAppUpdater({
            updater: require('electron-updater').autoUpdater,
            app,
            settings: store,
            Notification,
            cancelInstall: () => { settingsQuitReady = false; },
            openExternal: url => shell.openExternal(url),
            onState: state => {
                if (configWindow && !configWindow.isDestroyed()) {
                    configWindow.webContents.send('updateStatus', state);
                }
            },
            beforeInstall: async () => {
                let timeout;
                try {
                    const saved = await Promise.race([
                        store.flush(),
                        new Promise(resolve => { timeout = setTimeout(() => resolve(false), 3000); })
                    ]);
                    if (!saved) {
                        throw new Error('Settings could not be saved before updating.');
                    }
                    // The updater starts the installer before quitting. Flush first and
                    // let its quit proceed without the normal asynchronous quit guard.
                    settingsQuitReady = true;
                } finally {
                    clearTimeout(timeout);
                }
            }
        });
        const timer = setInterval(() => applicationUpdater.check(), 6 * 60 * 60 * 1000);
        timer.unref();
    }
    return applicationUpdater.check();
}

ipcMain.handle('getUpdateStatus', () => scrUpdater?.getState() || applicationUpdater?.getState() || {status: 'idle'});
ipcMain.on('checkForUpdates', event => {
    if (configWindow && event.sender === configWindow.webContents) {
        checkForUpdate();
    }
});
ipcMain.on('restartForUpdate', event => {
    if (configWindow && event.sender === configWindow.webContents) {
        applicationUpdater?.restart();
    }
});

//events from browser windows
ipcMain.on('quitApp', (event, arg) => {
    quitApp();
});

ipcMain.on('keyPress', (event, key) => {
    if (key === 'ArrowLeft' || key === 'ArrowRight'
        || (key === store.get('skipKey') && store.get('skipVideosWithKey'))) {
        for (let i = 0; i < screens.length; i++) {
            screens[i].webContents.send(key === 'ArrowLeft' ? 'previousVideo' : 'newVideo');
        }
    } else {
        quitApp();
    }
});

ipcMain.on('updateCache', (event) => {
    updateVideoCache(() => event.reply('displaySettings'));
    updateCustomVideos();
});

ipcMain.on('deleteCache', async (event) => {
    await removeAllVideosInCache();
    event.reply('displaySettings');
});

ipcMain.on('openCache', (event) => {
    shell.openExternal(cachePath);
});

ipcMain.on('openConfigFolder', (event) => {
    shell.openExternal(app.getPath('userData'));
});

ipcMain.on('selectCustomLocation', async (event, arg) => {
    try {
        const result = await dialog.showOpenDialog(screens[0], {
            properties: ['openDirectory']
        });
        if (result.canceled || !result.filePaths.length) {
            return;
        }
        const directory = result.filePaths[0];
        const files = await fs.promises.readdir(directory);
        const videoList = files.filter(file => file.includes('.mp4') || file.includes('.webm') || file.includes('.ogv'));
        videoList.path = directory;
        event.reply('newCustomVideos', videoList, directory);
    } catch (error) {
        console.error('Unable to select custom video location', error);
    }
});

ipcMain.on('selectCacheLocation', async (event, arg) => {
    try {
        const result = await dialog.showOpenDialog(screens[0], {
            properties: ['openDirectory']
        });
        const newPath = result.filePaths[0];
        if (!result.canceled && newPath !== undefined) {
            await fs.promises.mkdir(path.join(newPath, "temp"), {recursive: true});
            cachePath = newPath;
            store.set('cachePath', newPath);
            await updateVideoCache(() => {
                event.reply('displaySettings');
            });
        }
    } catch (error) {
        console.error('Unable to select cache location', error);
    }
});

ipcMain.on('refreshCache', async (event) => {
    if (store.get('immediatelyUpdateVideoCache')) {
        await pruneVideoCache();
        downloadVideos();
    }
});

ipcMain.on('selectFile', async (event, args) => {
    let type = args[0];
    let position = args[1];
    let line = args[2];
    const filters = {
        'image': {name: 'Image', extensions: ['jpg', 'jpeg', 'png', 'gif']}
    };
    try {
        const result = await dialog.showOpenDialog(screens[0], {
            properties: ['openFile'],
            filters: [filters[type]]
        });
        if (!result.canceled && result.filePaths.length) {
            let displayText = store.get('displayText');
            displayText[position][line].imagePath = result.filePaths[0];
            store.set('displayText', displayText);
            event.reply('updateAttribute', ['imageFileName', result.filePaths[0]]);
        }
    } catch (error) {
        console.error('Unable to select image file', error);
    }
});

ipcMain.on('openPreview', (event, monitor) => {
    if (event.sender !== configWindow?.webContents || preview) {
        return;
    }
    createSSPWindow(launchArguments, monitor);
});

ipcMain.on('openFullscreenPreview', event => {
    if (event.sender !== configWindow?.webContents || preview) {
        return;
    }
    preview = true;
    nq = false;
    createSSWindow();
});

ipcMain.on('openInfoEditor', (event) => {
    createEditWindow(launchArguments);
});

let transferringSettings = false;
for (const [channel, transfer] of Object.entries({exportSettings, importSettings})) {
    ipcMain.handle(channel, async event => {
        if (event.sender !== configWindow?.webContents || transferringSettings) {
            return {};
        }
        transferringSettings = true;
        try {
            const completed = await transfer(dialog, configWindow, store);
            if (completed && channel === 'importSettings') {
                allowedVideos = store.get('allowedVideos');
                calculateAstronomy();
                setupGlobalShortcut();
                if (!await store.flush()) {
                    return {completed, warning: 'Settings were applied, but Aerial could not save them to disk.'};
                }
            }
            return {completed};
        } catch (error) {
            return {error: error.message};
        } finally {
            transferringSettings = false;
        }
    });
}

ipcMain.on('refreshConfig', (event) => {
    setUpConfigFile();
    closeAllWindows();
    createConfigWindow();
});

ipcMain.on('resetConfig', (event) => {
    store.clear();
    setUpConfigFile();
    closeAllWindows();
    createConfigWindow();
    //app.quit();
});

ipcMain.on('updateLocation', (event) => {
    calculateAstronomy();
    if (astronomy.calculated) {
        store.set('sunrise', (astronomy.sunrise.getHours() < 10 ? '0' : "") + astronomy.sunrise.getHours() + ':' + (astronomy.sunrise.getMinutes() < 10 ? '0' : "") + astronomy.sunrise.getMinutes());
        store.set('sunset', (astronomy.sunset.getHours() < 10 ? '0' : "") + astronomy.sunset.getHours() + ':' + (astronomy.sunset.getMinutes() < 10 ? '0' : "") + astronomy.sunset.getMinutes());
        event.reply('displaySettings');
    }
});

ipcMain.handle('compatibleVideo', async (event, id) => {
    if (!store.get('prepareCompatibleVideos')) {
        throw new Error('Compatible video preparation is disabled');
    }
    const video = videos.find(video => video.id === id) || (store.get('customVideos') || []).find(video => video.id === id);
    if (!video) {
        throw new Error('Unknown video');
    }
    const sources = getVideoSources(video, store);
    if (!sources.length) {
        throw new Error('Video is excluded by playback settings');
    }
    const cached = path.join(store.get('cachePath'), `${id}.mov`);
    const original = video.path || cached;
    let source;
    if (!video.path && fs.existsSync(cached)) {
        source = await compatibleSource({...video, path: cached}).catch(() => compatibleSource({...video, path: sources[0]}));
    } else {
        source = await compatibleSource({...video, path: sources[0]});
    }
    if (store.get('prepareCompatibleVideos') && store.get('deleteOriginalsAfterConversion')) {
        try {
            await deleteConvertedOriginal(source, original);
            store.set('downloadedVideos', (store.get('downloadedVideos') || []).filter(value => value !== id));
        } catch (error) {
            console.error('Unable to delete converted original', error);
        }
    }
    store.set('videoCacheSize', await getCacheSizeAsync());
    return source;
});

ipcMain.handle('newVideoId', (event, lastPlayed) => {
    const requestedId = typeof lastPlayed === 'object' && lastPlayed ? lastPlayed.requestedId : null;
    lastPlayed = typeof lastPlayed === 'object' && lastPlayed ? lastPlayed.lastPlayed : lastPlayed;
    if (currentlyPlaying === '') {
        onFirstVideoPlayed();
    }

    const snapshot = store.store;
    const senderId = event.sender.id;
    if (!monitorPlayback.has(senderId)) {
        monitorPlayback.set(senderId, {playing: [], pending: null});
        event.sender.once('destroyed', () => monitorPlayback.delete(senderId));
    }
    const playback = monitorPlayback.get(senderId);
    if (lastPlayed && !playback.playing.length) {
        playback.playing = [lastPlayed];
    }
    const settings = {get: key => snapshot[key]};
    const customById = new Map((snapshot.customVideos || []).map(video => [video.id, video]));
    let candidates = (settings.get('allowedVideos') || []).filter(id => {
        const video = videosById.get(id);
        return video ? getVideoSources(video, settings).length > 0 : customById.has(id);
    });
    const strict = settings.get('preventSameVideoOnScreens') && !settings.get('sameVideoOnScreens');
    const scarce = new Set(candidates).size < screen.getAllDisplays().length;
    if ((strict || settings.get('avoidDuplicateVideos')) && !settings.get('sameVideoOnScreens')) {
        const occupied = new Set();
        for (const [id, state] of monitorPlayback) {
            if (id !== senderId) {
                state.playing.forEach(videoId => occupied.add(videoId));
                if (state.pending) {
                    occupied.add(state.pending);
                }
            }
        }
        const available = candidates.filter(id => !occupied.has(id));
        if (available.length || (strict && !scarce)) {
            candidates = available;
        }
    }
    if (!candidates.length) {
        throw new Error('No selected videos are currently available for this monitor');
    }
    // Explicit history navigation and recovery still reserve and validate the video.
    if (requestedId && candidates.includes(requestedId)) {
        playback.pending = requestedId;
        return requestedId;
    }
    // Cross-monitor uniqueness takes priority when only this monitor's video is free.
    const alternatives = candidates.filter(id => id !== lastPlayed);
    if (alternatives.length) {
        candidates = alternatives;
    }
    if (settings.get('timeOfDay')) {
        const timedIds = new Set(tod[getTimeOfDay(settings)]);
        const timed = candidates.filter(id => timedIds.has(id));
        if (timed.length) {
            candidates = timed;
        }
    }
    if (!candidates.length) {
        throw new Error('No selected videos match playback settings');
    }
    if (settings.get('sameVideoOnScreens') && currentlyPlaying !== lastPlayed && candidates.includes(currentlyPlaying)) {
        playback.pending = currentlyPlaying;
        return currentlyPlaying;
    }
    function newId() {
        let choices = candidates;
        if (settings.get('avoidDuplicateVideos')) {
            const fresh = choices.filter(id => !previouslyPlayed.includes(id));
            if (fresh.length) {
                choices = fresh;
            } else {
                // Relax history oldest first, retaining active-video exclusions.
                const oldest = Math.min(...choices.map(id => previouslyPlayed.lastIndexOf(id)));
                choices = choices.filter(id => previouslyPlayed.lastIndexOf(id) === oldest);
            }
        }
        const id = choices[randomInt(0, choices.length)];
        previouslyPlayed.push(id);
        previouslyPlayed = previouslyPlayed.slice(-Math.max(2, screen.getAllDisplays().length * 2));
        playback.pending = id;
        return id;
    }

    currentlyPlaying = newId();
    return currentlyPlaying;
})

ipcMain.on('videoPlaybackState', (event, state) => {
    const playback = monitorPlayback.get(event.sender.id);
    if (!playback || !state || !Array.isArray(state.playing)) {
        return;
    }
    playback.playing = state.playing.filter(id => typeof id === 'string' && id.length > 0).slice(0, 2);
    playback.pending = typeof state.pending === 'string' ? state.pending : null;
});

ipcMain.on('newGlobalShortcut', (event) => {
    setupGlobalShortcut();
});

ipcMain.on('consoleLog', (event, msg) => {
    console.log(msg);
});

//events from the system
powerMonitor.on('resume', () => {
    //let Aerial know that the system has been woken up so it can run again
    isComputerSleeping = false;
    isComputerSuspendedOrLocked = false;
    closeAllWindows();
});

powerMonitor.on('suspend', () => {
    isComputerSuspendedOrLocked = true;
    closeAllWindows();
});

powerMonitor.on('lock-screen', () => {
    isComputerSuspendedOrLocked = true;
    closeAllWindows();
});

powerMonitor.on('unlock-screen', () => {
    isComputerSuspendedOrLocked = false;
    closeAllWindows();
});

//let Aerial load the video with Apple's self-signed cert
app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
    if (url.match(/^https:\/\/sylvan.apple.com/) !== null) {
        event.preventDefault();
        callback(true)
    } else {
        callback(false)
    }
});

function setupGlobalShortcut() {
    if (isScr) {
        return;
    }
    globalShortcut.unregisterAll();
    if (store.get("enableGlobalShortcut")) {
        globalShortcut.register(`${store.get("globalShortcutModifier1") + store.get("globalShortcutModifier2")}+${store.get("globalShortcutKey")}`, () => {
            createSSWindow();
        })
    }
}

//video functions
function updateCustomVideos() {
    let allowedVideos = store.get('allowedVideos');
    let customVideos = store.get('customVideos');
    for (let i = 0; i < allowedVideos.length; i++) {
        if (allowedVideos[i][0] === "_") {
            let index = customVideos.findIndex((e) => {
                if (allowedVideos[i] === e.id) {
                    return true;
                }
            });
            if (index === -1) {
                allowedVideos.splice(index, 1);
                i--;
            }
        }
    }
    store.set('allowedVideos', allowedVideos);
}

async function downloadVideos() {
    if (downloading) {
        return;
    }
    downloading = true;
    try {
        while (true) {
            const snapshot = store.store;
            const settings = {get: key => snapshot[key]};
            const allowed = getVideosToDownload(settings);
            const downloaded = new Set(snapshot.downloadedVideos || []);
            let next;
            const destination = cachePath;
            for (const id of allowed) {
                if (downloaded.has(id) || id[0] === '_') {
                    continue;
                }
                if (snapshot.prepareCompatibleVideos && snapshot.deleteOriginalsAfterConversion) {
                    try {
                        await fs.promises.access(convertedPath(path.join(destination, 'converted'), {id}));
                        continue;
                    } catch (error) {
                        if (error.code !== 'ENOENT') {
                            throw error;
                        }
                    }
                }
                next = videosById.get(id);
                break;
            }
            if (!next) {
                break;
            }
            const temporary = path.join(destination, 'temp', `${next.id}.mov`);
            try {
                await downloadFile(getVideoSources(next, settings)[0], temporary);
                // A cache location change invalidates work targeting the old directory.
                if (destination !== cachePath) {
                    continue;
                }
                await fs.promises.copyFile(temporary, path.join(destination, `${next.id}.mov`));
                const size = await getCacheSizeAsync(destination);
                if (destination === cachePath) {
                    store.set({
                        downloadedVideos: [...new Set([...(store.get('downloadedVideos') || []), next.id])],
                        videoCacheSize: size
                    });
                }
            } finally {
                await fs.promises.unlink(temporary).catch(error => {
                    if (error.code !== 'ENOENT') {
                        console.error('Unable to remove temporary video', error);
                    }
                });
            }
        }
    } catch (error) {
        console.error('Unable to download video', error);
    } finally {
        downloading = false;
    }
}

function getVideosToDownload(settings = store) {
    const snapshot = settings === store ? store.store : null;
    if (snapshot) {
        settings = {get: key => snapshot[key]};
    }
    const allowed = new Set(settings.get('videoCache') ? settings.get('allowedVideos') : []);
    for (const id of settings.get('alwaysDownloadVideos') || []) {
        allowed.add(id);
    }
    if (settings.get('videoCacheProfiles') && settings.get('videoCache')) {
        for (const profile of settings.get('videoProfiles') || []) {
            profile.videos.forEach(id => allowed.add(id));
        }
    }
    const never = new Set(settings.get('neverDownloadVideos') || []);
    return [...allowed].filter(id => {
        const video = videosById.get(id);
        return !never.has(id) && video && getVideoSources(video, settings).length > 0;
    });
}

async function getCacheSizeAsync(directory = cachePath) {
    let size = 0;
    const entries = await fs.promises.readdir(directory, {withFileTypes: true});
    for (const entry of entries) {
        const file = path.join(directory, entry.name);
        try {
            if (entry.isDirectory()) {
                if (entry.name === 'converted') {
                    size += await getCacheSizeAsync(file);
                }
            } else {
                size += (await fs.promises.stat(file)).size;
            }
        } catch (error) {
            if (error.code !== 'ENOENT') {
                throw error;
            }
        }
    }
    return size;
}

// Cache maintenance runs in order so repeated changes do not overlap deletions.
let cacheMaintenance = Promise.resolve();

function maintainCache(work) {
    cacheMaintenance = cacheMaintenance.then(work).catch(error => {
        console.error('Unable to maintain video cache', error);
    });
    return cacheMaintenance;
}

async function unlinkCachedFile(file) {
    try {
        await fs.promises.unlink(file);
        return true;
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
        return false;
    }
}

function removeAllVideosInCache() {
    return maintainCache(async () => {
        const directory = cachePath;
        const entries = await fs.promises.readdir(directory, {withFileTypes: true});
        for (const entry of entries) {
            const file = path.join(directory, entry.name);
            if (entry.name === 'converted' && entry.isDirectory()) {
                // Converted outputs are files; preserve any unexpected subdirectories.
                const converted = await fs.promises.readdir(file, {withFileTypes: true});
                for (const output of converted) {
                    if (!output.isDirectory()) {
                        await unlinkCachedFile(path.join(file, output.name));
                    }
                }
            } else if (!entry.isDirectory()) {
                await unlinkCachedFile(file);
            }
        }
        if (directory === cachePath) {
            await updateVideoCache();
        }
    });
}

function pruneVideoCache() {
    return maintainCache(async () => {
        const snapshot = store.store;
        const directory = cachePath;
        const allowed = snapshot.videoCacheRemoveUnallowed
            ? new Set(getVideosToDownload({get: key => snapshot[key]})) : null;
        const never = new Set(snapshot.neverDownloadVideos || []);
        let changed = false;
        for (const id of snapshot.downloadedVideos || []) {
            if (never.has(id) || (allowed && !allowed.has(id))) {
                changed = await unlinkCachedFile(path.join(directory, `${id}.mov`)) || changed;
            }
        }
        // No deletion means no reason to rescan the entire cache or rewrite settings.
        if (changed && directory === cachePath) {
            await updateVideoCache();
        }
    });
}

async function updateVideoCache(callback) {
    const directory = cachePath;
    try {
        const files = await fs.promises.readdir(directory);
        const size = await getCacheSizeAsync(directory);
        if (directory !== cachePath) {
            return;
        }
        const changes = {videoCacheSize: size};
        if (!downloading) {
            changes.downloadedVideos = files.filter(file => file.endsWith('.mov')).map(file => file.slice(0, -4));
        }
        store.set(changes);
        if (callback) {
            callback();
        }
    } catch (error) {
        console.error('Unable to update video cache', error);
    }
}

async function clearCacheTemp() {
    const directory = path.join(cachePath, 'temp');
    try {
        await fs.promises.mkdir(directory, {recursive: true});
        const entries = await fs.promises.readdir(directory, {withFileTypes: true});
        for (const entry of entries) {
            if (!entry.isDirectory()) {
                await unlinkCachedFile(path.join(directory, entry.name));
            }
        }
    } catch (error) {
        console.error('Unable to clear temporary cache', error);
    }
}

//open & close functions
function quitApp() {
    if (!nq) {
        if (lockRequested) {
            return;
        }
        if (!isScr && !preview && store.get("lockAfterRun") && (new Date() - startTime) / 1000 > store.get("lockAfterRunAfter")) {
            lockComputer();
            // LockWorkStation is asynchronous. Keep every display covered until
            // powerMonitor confirms the session lock and closes the windows.
            return;
        }
        closeAllWindows(preview);
        currentlyPlaying = '';
    }
}

function closeAllWindows(preserveConfig = false) {
    monitorPlayback.clear();
    clearScreensaverTimers();
    lockRequested = false;
    for (let i = 0; i < screens.length; i++) {
        if ((!preserveConfig || screens[i] !== configWindow) && !screens[i].isDestroyed()) {
            screens[i].close();
        }
    }
    screens = preserveConfig ? screens.filter(win => win === configWindow && !win.isDestroyed()) : [];
    if (preserveConfig) {
        preview = false;
    }
    currentlyPlaying = '';
}

function sleepComputer() {
    if (isScr || preview) {
        return
    }
    closeAllWindows();
    exec("rundll32.exe powrprof.dll, SetSuspendState Sleep");
    isComputerSleeping = true;
}

function lockComputer() {
    if (isScr || preview || lockRequested) {
        return;
    }
    lockRequested = true;
    try {
        exec("Rundll32.exe user32.dll,LockWorkStation", error => {
            if (error) {
                lockRequested = false;
                console.error('Unable to lock the computer:', error);
            }
        });
    } catch (error) {
        lockRequested = false;
        console.error('Unable to lock the computer:', error);
    }
}

//idle startup timer
let checkingDisplayPower = false;

function canLaunchScreensaver() {
    const startAfter = store.get('startAfter');
    return screens.length === 0 && !suspend && !isComputerSleeping &&
        !isComputerSuspendedOrLocked && startAfter > 0 &&
        powerMonitor.getSystemIdleState(startAfter * 60) === 'idle' &&
        (store.get('runOnBattery') || !powerMonitor.isOnBatteryPower());
}

async function launchScreensaver() {
    if (checkingDisplayPower || !canLaunchScreensaver()) {
        return;
    }
    checkingDisplayPower = true;
    try {
        const displayRequired = (store.get('ES_DISPLAY_REQUIRED') ?? true) && await isDisplayRequired();
        if (displayRequired || (store.get('QUNS_BUSY') && await isFullscreenAppActive())) {
            return;
        }
        // Input, settings, or power state may have changed during the query.
        if (!displayRequired && canLaunchScreensaver()) {
            createSSWindow();
        }
    } catch (error) {
        // Skip this attempt if Windows cannot confirm it is safe to start.
        console.warn('Unable to query screensaver activation guards:', error.message);
    } finally {
        checkingDisplayPower = false;
    }
}

if (!isScr) {
    setInterval(launchScreensaver, 15000);
}

let blankInterval;
let sleepTimeout;
let screensBlanked = false;

function clearScreensaverTimers() {
    clearInterval(blankInterval);
    clearTimeout(sleepTimeout);
    blankInterval = undefined;
    sleepTimeout = undefined;
    screensBlanked = false;
}

function onFirstVideoPlayed() {
    setTimeOfDayList();
    const minutes = Number(store.get('blankAfter'));
    if (preview || blankInterval !== undefined || screensBlanked || !Number.isFinite(minutes) || minutes <= 0) {
        return;
    }
    const started = Date.now();
    blankInterval = setInterval(() => {
        if (screens.length === 0) {
            clearScreensaverTimers();
        } else if (Number(store.get('blankAfter')) > 0 && Date.now() - started >= Number(store.get('blankAfter')) * 60 * 1000) {
            blankScreensaver();
        }
    }, 30000);
}

function scheduleSleepAfterBlank() {
    if (isScr) {
        return;
    }
    const minutes = Number(store.get('sleepAfterBlankDelay') ?? 0);
    if (!store.get('sleepAfterBlank') || !Number.isFinite(minutes) || minutes < 0) {
        return;
    }
    const delay = minutes * 60 * 1000;
    const transition = Math.max(0, Number(store.get('videoTransitionLength')) || 0) * 3;
    sleepTimeout = setTimeout(() => {
        sleepTimeout = undefined;
        if (screensBlanked && screens.length > 0 && !preview && store.get('sleepAfterBlank')) {
            sleepComputer();
        }
    }, transition + delay);
}

function blankScreensaver() {
    if (preview || screensBlanked || screens.length === 0) {
        return;
    }
    screensBlanked = true;
    clearInterval(blankInterval);
    blankInterval = undefined;
    for (let i = 0; i < screens.length; i++) {
        screens[i].webContents.send('blankTheScreen');
    }
    scheduleSleepAfterBlank();
}

//Time of day code functions
function setTimeOfDayList() {
    tod = {day: [], night: [], twilight: [], none: []};
    if (store.get('timeOfDay')) {
        for (let i = 0; i < allowedVideos.length; i++) {
            let index = videos.findIndex((e) => {
                if (allowedVideos[i] === e.id) {
                    return true;
                }
            });
            //some people seem to be getting errors where video[index] doesn't exit, this line will fix it.
            if (videos[index]) {
                switch (videos[index].timeOfDay) {
                    case "day":
                        tod.day.push(allowedVideos[i]);
                        break;
                    case "night":
                        tod.night.push(allowedVideos[i]);
                        break;
                    case "twilight":
                        tod.twilight.push(allowedVideos[i]);
                        break;
                    default:
                        tod.none.push(allowedVideos[i]);
                }
            }
        }
        for (const period of ['day', 'night', 'twilight']) {
            if (tod[period].length <= 3) {
                tod[period].push(...tod.none);
            }
        }
    }
}

setTimeOfDayList();

function getTimeOfDay(settings = store) {
    let cHour = new Date().getHours();
    let cMin = new Date().getMinutes();
    let sunriseHour = Number(settings.get('sunrise').substring(0, 2));
    let sunriseMinute = Number(settings.get('sunrise').substring(3, 5));
    let sunsetHour = Number(settings.get('sunset').substring(0, 2));
    let sunsetMinute = Number(settings.get('sunset').substring(3, 5));
    const minutes = cHour * 60 + cMin;
    const sunrise = sunriseHour * 60 + sunriseMinute;
    const sunset = sunsetHour * 60 + sunsetMinute;
    const distance = boundary => Math.abs(((minutes - boundary + 2160) % 1440) - 720);
    if (distance(sunrise) <= 30 || distance(sunset) <= 30) {
        return 'twilight';
    }
    const daylightLength = (sunset - sunrise + 1440) % 1440;
    return (minutes - sunrise + 1440) % 1440 < daylightLength ? 'day' : 'night';
}

//astronomy code
function calculateAstronomy() {
    if (store.get('latitude') !== "" && store.get('longitude') !== "") {
        let sunTimes = SunCalc.getTimes(new Date(), store.get('latitude'), store.get('longitude'));
        let moonTimes = SunCalc.getMoonTimes(new Date(), store.get('latitude'), store.get('longitude'))
        astronomy.sunrise = sunTimes.sunrise;
        astronomy.sunset = sunTimes.sunset;
        astronomy.moonrise = moonTimes.rise;
        astronomy.moonset = moonTimes.set;
        astronomy.calculated = true;
        store.set('astronomy', astronomy);
    }
}

//helper functions
function randomInt(min, max) {
    return Math.floor(Math.random() * max) - min;
}
