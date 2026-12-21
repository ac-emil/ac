/*
 * ============================================================================
 * Unified Cookie Consent & Geo-IP Tracking Blocker
 * Designed for Aesthetic Conversion
 *
 * Integrates:
 * 1. Geo-IP Country Detection & Blocking (GeoJS + 12h cookie cache + retries)
 * 2. Vanilla JavaScript Cookie Consent Manager (Banner, Modal, Preferences, GPC)
 *    - Analytics: opt-out by default (configurable via CONFIG.analyticsDefaultGranted)
 *    - Marketing: opt-in by default (and disabled when GPC is active)
 * 3. Google Consent Mode v2 & dataLayer Integration
 * 4. Dual Script Selector Support:
 *    - <script type="text/plain" data-consent="functional|analytics|marketing">
 *    - <script type="ac-code"> (legacy Aesthetic Conversion tracking tag)
 * 5. Hostname Blocking: no analytics/marketing on staging domains (*.webflow.io)
 * ============================================================================
 */
(function () {
    "use strict";

    // ========================================================================
    // 1. CONFIGURATION: Customize Blocked Countries & Settings Here
    // ========================================================================
    var CONFIG = {
        // List of 2-letter ISO country codes where tracking is completely disabled.
        // Add or remove country codes as needed (e.g. "US", "GB", "DE", etc.)
        // blockedCountries: ["CN", "RU", "IN", "PK", "BD", "BR", "SG"],
        blockedCountries: ["CN", "RU", "SG"],

        // Analytics consent model:
        // true  = opt-out (enabled by default until the user opts out or country is blocked)
        // false = opt-in  (disabled until the user explicitly accepts)
        analyticsDefaultGranted: true,

        // GeoJS endpoint for IP-to-country lookup
        geoApiUrl: "https://get.geojs.io/v1/ip/country.json",

        // Cookie caching settings for detected country
        geoCookieName: "userCountry",
        geoCacheHours: 12,

        // Geo API retry and timeout settings
        geoMaxRetries: 3,
        geoRetryDelayMs: 1000,
        geoTimeoutMs: 3500,

        // If the Geo API fails completely:
        // false = allow tracking (fail-open), true = block tracking (fail-closed)
        blockOnGeoError: false,

        // Domains where analytics & marketing tracking never activates (e.g. staging).
        // Each entry matches the domain itself and all its subdomains,
        // so "webflow.io" blocks "mysite.webflow.io".
        blockedHostnames: ["webflow.io"],

        // Cookie consent storage settings
        storageKey: "site-cookie-consent",
        consentVersion: 1,
        consentDays: 180,

        // Default category for <script type="ac-code"> tags without explicit data-consent
        defaultAcCategory: "marketing",

        // Set to true if you want to completely hide the banner in blocked countries
        hideBannerForBlockedCountries: false,

        // Set to true (or append ?cookie_debug=1 to the URL) to enable verbose console logs
        debug: false
    };

    // ========================================================================
    // 2. STATE VARIABLES & LOGGING
    // ========================================================================
    var debugEnabled = CONFIG.debug || isDebugQueryEnabled();
    var root;
    var banner;
    var modal;
    var settingsOptions;
    var consentInputs;
    var bannerGpcNote;
    var modalGpcNote;
    var gpcActive = Boolean(typeof navigator !== "undefined" && navigator.globalPrivacyControl === true);
    var currentConsent = createDefaultConsent();
    var previousFocus = null;
    var originalBodyOverflow = "";
    var hasStoredChoice = false;

    // Geo-IP State
    var detectedCountry = null;
    var isGeoBlocked = false;
    var isHostBlocked = checkIsHostBlocked();
    var geoResolved = false;
    var resolveGeoPromise;
    var geoResolvedPromise = new Promise(function (resolve) {
        resolveGeoPromise = resolve;
    });

    // Consent Mode & Script Activation Guards
    var gtagDefaultInitialized = false;
    var lastGtagStateKey = null;
    var hasGrantedOrActivated = {
        analytics: false,
        marketing: false
    };
    var isActivatingScripts = false;
    var pendingScriptActivation = false;

    function isDebugQueryEnabled() {
        try {
            return typeof window !== "undefined" &&
                window.location &&
                typeof window.location.search === "string" &&
                /(?:^|[?&])cookie_debug=1(?:&|$)/.test(window.location.search);
        } catch (error) {
            return false;
        }
    }

    function logInfo() {
        if (debugEnabled && typeof console !== "undefined" && typeof console.info === "function") {
            console.info.apply(console, arguments);
        }
    }

    function logWarn() {
        if (debugEnabled && typeof console !== "undefined" && typeof console.warn === "function") {
            console.warn.apply(console, arguments);
        }
    }

    logInfo("[Cookie Consent + GeoBlock] Script execution started");

    // ========================================================================
    // 3. COOKIE & STORAGE HELPERS
    // ========================================================================
    function getSecureCookieSuffix() {
        try {
            return window.location && window.location.protocol === "https:" ? "; Secure" : "";
        } catch (error) {
            return "";
        }
    }

    function setCookie(name, value, hours) {
        try {
            var expires = new Date(Date.now() + hours * 3600000).toUTCString();
            document.cookie = encodeURIComponent(name) + "=" + encodeURIComponent(value) +
                "; expires=" + expires + "; path=/; SameSite=Lax" + getSecureCookieSuffix();
        } catch (error) {
            // Ignore cookie write failures in restricted environments
        }
    }

    function deleteCookie(name) {
        try {
            var encoded = encodeURIComponent(name);
            var secure = getSecureCookieSuffix();
            document.cookie = encoded + "=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/; SameSite=Lax" + secure;
            document.cookie = encoded + "=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/;";
        } catch (error) {
            // Ignore cookie deletion failures
        }
    }

    function getCookie(name) {
        try {
            var pattern = "(?:^|; )" + encodeURIComponent(name).replace(/[-.+*]/g, "\\$&") + "=([^;]*)";
            var match = document.cookie.match(new RegExp(pattern));
            return match ? decodeURIComponent(match[1]) : null;
        } catch (error) {
            return null;
        }
    }

    function clearAnalyticsCookies() {
        try {
            var cookieString = document.cookie || "";
            if (!cookieString) return;

            var parts = cookieString.split(";");
            var names = [];

            for (var i = 0; i < parts.length; i++) {
                var eqIndex = parts[i].indexOf("=");
                var rawName = (eqIndex > -1 ? parts[i].slice(0, eqIndex) : parts[i]).trim();
                if (
                    rawName === "_ga" ||
                    rawName === "_gid" ||
                    rawName === "_gat" ||
                    rawName.indexOf("_ga_") === 0 ||
                    rawName.indexOf("_gat_") === 0
                ) {
                    names.push(rawName);
                }
            }

            if (!names.length) return;

            var hostParts = (window.location && window.location.hostname ? window.location.hostname : "").split(".");
            var domains = [""];
            for (var d = 0; d < hostParts.length - 1; d++) {
                var candidate = hostParts.slice(d).join(".");
                domains.push(candidate);
                domains.push("." + candidate);
            }

            var secure = getSecureCookieSuffix();
            for (var n = 0; n < names.length; n++) {
                for (var j = 0; j < domains.length; j++) {
                    var domainAttr = domains[j] ? "; domain=" + domains[j] : "";
                    document.cookie = names[n] + "=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/" + domainAttr + "; SameSite=Lax" + secure;
                    document.cookie = names[n] + "=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/" + domainAttr;
                }
            }

            logInfo("[Cookie Consent] Cleared analytics cookies:", names);
        } catch (error) {
            // Ignore cookie cleanup failures
        }
    }

    function createDefaultConsent() {
        return {
            functional: true,
            analytics: CONFIG.analyticsDefaultGranted === true,
            marketing: false
        };
    }

    function normalizeCategory(category) {
        var value = String(category || "").trim().toLowerCase();

        if (value === "functional" || value === "necessary" || value === "essential") {
            return "functional";
        }
        if (value === "analytics" || value === "statistics" || value === "performance") {
            return "analytics";
        }
        if (
            value === "marketing" ||
            value === "advertising" ||
            value === "targeting" ||
            value === "personalization" ||
            value === "personalisation"
        ) {
            return "marketing";
        }
        return "unknown";
    }

    function getScriptCategory(script) {
        var explicitCategory = script.getAttribute("data-consent");
        if (explicitCategory !== null && explicitCategory.trim() !== "") {
            return explicitCategory;
        }
        if (script.getAttribute("type") === "ac-code") {
            return CONFIG.defaultAcCategory;
        }
        return "unknown";
    }

    function getConsentFromStorage() {
        try {
            var savedValue = window.localStorage.getItem(CONFIG.storageKey);
            if (!savedValue) return null;

            var saved = JSON.parse(savedValue);
            if (
                !saved ||
                saved.version !== CONFIG.consentVersion ||
                typeof saved.expiresAt !== "number" ||
                Date.now() >= saved.expiresAt
            ) {
                window.localStorage.removeItem(CONFIG.storageKey);
                return null;
            }

            return {
                functional: true,
                analytics: saved.analytics === true,
                marketing: saved.marketing === true,
                updatedAt: saved.updatedAt,
                expiresAt: saved.expiresAt,
                source: typeof saved.source === "string" ? saved.source : "saved-preferences"
            };
        } catch (error) {
            return null;
        }
    }

    function storeConsent(consent, source) {
        var now = Date.now();
        var record = {
            version: CONFIG.consentVersion,
            functional: true,
            analytics: consent.analytics === true,
            marketing: gpcActive ? false : consent.marketing === true,
            updatedAt: now,
            expiresAt: now + CONFIG.consentDays * 24 * 60 * 60 * 1000,
            source: source || "preferences"
        };

        try {
            window.localStorage.setItem(CONFIG.storageKey, JSON.stringify(record));
        } catch (error) {
            // Storage quota exceeded or disabled
        }

        return {
            functional: true,
            analytics: record.analytics,
            marketing: record.marketing,
            updatedAt: record.updatedAt,
            expiresAt: record.expiresAt,
            source: record.source
        };
    }

    // ========================================================================
    // 4. GEO-IP & COUNTRY LOOKUP
    // ========================================================================
    function isValidCountryCode(code) {
        return typeof code === "string" && /^[A-Z]{2}$/.test(code);
    }

    function checkIsCountryBlocked(countryCode) {
        if (!isValidCountryCode(countryCode)) {
            return CONFIG.blockOnGeoError;
        }
        return CONFIG.blockedCountries.indexOf(countryCode) !== -1;
    }

    function checkIsHostBlocked() {
        try {
            var host = String(window.location.hostname || "").toLowerCase().replace(/\.$/, "");
            for (var i = 0; i < CONFIG.blockedHostnames.length; i++) {
                var blocked = String(CONFIG.blockedHostnames[i]).trim().toLowerCase();
                if (blocked && (host === blocked || host.slice(-(blocked.length + 1)) === "." + blocked)) {
                    return true;
                }
            }
        } catch (error) {
            // Ignore hostname lookup failures
        }
        return false;
    }

    function fetchWithTimeout(url, timeoutMs) {
        return new Promise(function (resolve, reject) {
            var didTimeout = false;
            var controller = typeof AbortController === "function" ? new AbortController() : null;
            var timer = setTimeout(function () {
                didTimeout = true;
                if (controller) {
                    try {
                        controller.abort();
                    } catch (e) {
                        // Ignore abort errors
                    }
                }
                reject(new Error("Geo API request timed out after " + timeoutMs + "ms"));
            }, timeoutMs);

            var fetchOptions = { headers: { Accept: "application/json" } };
            if (controller) {
                fetchOptions.signal = controller.signal;
            }

            fetch(url, fetchOptions)
                .then(function (response) {
                    clearTimeout(timer);
                    if (!didTimeout) resolve(response);
                })
                .catch(function (error) {
                    clearTimeout(timer);
                    if (!didTimeout) reject(error);
                });
        });
    }

    async function fetchCountryWithRetry() {
        var attempt = 0;
        while (attempt < CONFIG.geoMaxRetries) {
            try {
                var response = await fetchWithTimeout(CONFIG.geoApiUrl, CONFIG.geoTimeoutMs);
                if (response.ok) {
                    var data = await response.json();
                    var rawCountry = data && typeof data.country === "string" ? data.country.trim().toUpperCase() : "";
                    if (isValidCountryCode(rawCountry)) {
                        setCookie(CONFIG.geoCookieName, rawCountry, CONFIG.geoCacheHours);
                        logInfo("[Geo] Fetched country from GeoJS:", rawCountry);
                        return rawCountry;
                    }
                    logWarn("[Geo] GeoJS returned non-ISO country value:", data && data.country);
                    return "UNKNOWN";
                }
            } catch (err) {
                logWarn("[Geo] Geo API attempt " + (attempt + 1) + " failed:", err && err.message ? err.message : err);
            }

            attempt++;
            if (attempt < CONFIG.geoMaxRetries) {
                await new Promise(function (res) {
                    setTimeout(res, CONFIG.geoRetryDelayMs * attempt);
                });
            }
        }

        logWarn("[Geo] Geo API unavailable after " + CONFIG.geoMaxRetries + " attempts. Fallback to UNKNOWN.");
        return "UNKNOWN";
    }

    async function initializeGeo() {
        // Fast-path: Check cookie immediately (synchronous resolution)
        var fastCached = getCookie(CONFIG.geoCookieName);
        var normalizedCached = fastCached ? fastCached.trim().toUpperCase() : "";
        if (isValidCountryCode(normalizedCached)) {
            detectedCountry = normalizedCached;
            isGeoBlocked = checkIsCountryBlocked(detectedCountry);
            geoResolved = true;
            logInfo("[Geo] Immediate fast-path: Country=" + detectedCountry + ", Blocked=" + isGeoBlocked);
            resolveGeoPromise({ country: detectedCountry, blocked: isGeoBlocked });
            return;
        }

        // Asynchronous lookup
        try {
            var country = await fetchCountryWithRetry();
            detectedCountry = country;
            isGeoBlocked = checkIsCountryBlocked(detectedCountry);
        } catch (e) {
            detectedCountry = "UNKNOWN";
            isGeoBlocked = CONFIG.blockOnGeoError;
        }

        geoResolved = true;
        logInfo("[Geo] Country resolved: Country=" + detectedCountry + ", Blocked=" + isGeoBlocked);

        // Sync Consent Mode v2 now that Geo-IP is resolved
        updateGtagConsent(currentConsent);
        syncPreferenceInputs();
        resolveGeoPromise({ country: detectedCountry, blocked: isGeoBlocked });
    }

    // ========================================================================
    // 5. GOOGLE CONSENT MODE v2
    // ========================================================================
    function ensureGtag() {
        window.dataLayer = window.dataLayer || [];
        if (typeof window.gtag !== "function") {
            window.gtag = function () {
                window.dataLayer.push(arguments);
            };
        }
    }

    function hasExistingGtagConsentDefault() {
        if (!Array.isArray(window.dataLayer)) return false;
        for (var i = 0; i < window.dataLayer.length; i++) {
            var entry = window.dataLayer[i];
            if (entry && entry[0] === "consent" && entry[1] === "default") {
                return true;
            }
        }
        return false;
    }

    function getEffectiveFlags(consent) {
        var allowAnalytics = geoResolved && !isGeoBlocked && !isHostBlocked && Boolean(consent && consent.analytics === true);
        var allowMarketing = geoResolved && !isGeoBlocked && !isHostBlocked && !gpcActive && Boolean(consent && consent.marketing === true);
        return {
            analytics: allowAnalytics,
            marketing: allowMarketing
        };
    }

    function initGtagConsentDefault(consent) {
        if (gtagDefaultInitialized) return;
        gtagDefaultInitialized = true;

        ensureGtag();

        // Respect any inline gtag('consent', 'default', ...) already set in <head>
        if (!hasExistingGtagConsentDefault()) {
            if (geoResolved) {
                var flags = getEffectiveFlags(consent);
                var marketingState = flags.marketing ? "granted" : "denied";
                var analyticsState = flags.analytics ? "granted" : "denied";

                window.gtag("consent", "default", {
                    ad_storage: marketingState,
                    ad_user_data: marketingState,
                    ad_personalization: marketingState,
                    analytics_storage: analyticsState
                });

                if (flags.analytics) hasGrantedOrActivated.analytics = true;
                if (flags.marketing) hasGrantedOrActivated.marketing = true;
            } else {
                // Geo-IP is still resolving: deny by default and let Google tags wait for update
                window.gtag("consent", "default", {
                    ad_storage: "denied",
                    ad_user_data: "denied",
                    ad_personalization: "denied",
                    analytics_storage: "denied",
                    wait_for_update: CONFIG.geoTimeoutMs
                });
            }
        }

        // If Geo-IP already resolved synchronously via cookie, push initial consent state now
        if (geoResolved) {
            updateGtagConsent(consent);
        }
    }

    function updateGtagConsent(consent, forcePush) {
        // Wait until Geo-IP resolves before granting or pushing consent_update
        if (!geoResolved) {
            return;
        }

        ensureGtag();

        var flags = getEffectiveFlags(consent);
        var country = detectedCountry || "UNKNOWN";
        var stateKey = [flags.analytics, flags.marketing, country, isGeoBlocked].join("|");

        if (!forcePush && stateKey === lastGtagStateKey) {
            return;
        }
        lastGtagStateKey = stateKey;

        var marketingState = flags.marketing ? "granted" : "denied";
        var analyticsState = flags.analytics ? "granted" : "denied";

        window.gtag("consent", "update", {
            ad_storage: marketingState,
            ad_user_data: marketingState,
            ad_personalization: marketingState,
            analytics_storage: analyticsState
        });

        if (flags.analytics) hasGrantedOrActivated.analytics = true;
        if (flags.marketing) hasGrantedOrActivated.marketing = true;

        window.dataLayer.push({
            event: "cookie_consent_update",
            consent_functional: true,
            consent_analytics: flags.analytics,
            consent_marketing: flags.marketing,
            user_country: country,
            geo_blocked: isGeoBlocked
        });
    }

    // ========================================================================
    // 6. SCRIPT ACTIVATION (GEO & CONSENT GATED)
    // ========================================================================
    function consentAllows(category, consent) {
        var normalized = normalizeCategory(category);
        if (normalized === "functional") return true;
        if (isGeoBlocked || isHostBlocked) return false;
        if (normalized === "analytics") return Boolean(consent && consent.analytics === true);
        if (normalized === "marketing") return !gpcActive && Boolean(consent && consent.marketing === true);
        return false;
    }

    function activateScript(blockedScript) {
        return new Promise(function (resolve) {
            if (blockedScript.getAttribute("data-consent-activated") === "true") {
                return resolve();
            }

            if (!blockedScript.parentNode) {
                return resolve();
            }

            var liveScript = document.createElement("script");
            var hasSrc = blockedScript.hasAttribute("src");

            Array.prototype.forEach.call(blockedScript.attributes, function (attr) {
                if (
                    attr.name === "type" ||
                    attr.name === "data-consent" ||
                    attr.name === "data-consent-activated" ||
                    attr.name === "data-blocked-countries"
                ) {
                    return;
                }
                liveScript.setAttribute(attr.name, attr.value);
            });

            // Preserve execution order for non-async dynamic scripts
            if (!blockedScript.hasAttribute("async")) {
                liveScript.async = false;
            }

            var normalizedCategory = normalizeCategory(getScriptCategory(blockedScript));
            liveScript.setAttribute("data-consent-category", normalizedCategory);
            blockedScript.setAttribute("data-consent-activated", "true");

            if (normalizedCategory === "analytics") {
                hasGrantedOrActivated.analytics = true;
            } else if (normalizedCategory === "marketing") {
                hasGrantedOrActivated.marketing = true;
            }

            if (hasSrc) {
                liveScript.onload = function () {
                    logInfo("[Tracking] Loaded script:", liveScript.src);
                    resolve();
                };
                liveScript.onerror = function (err) {
                    if (typeof console !== "undefined" && typeof console.error === "function") {
                        console.error("[Tracking] Failed to load script:", liveScript.src, err);
                    }
                    resolve(); // Resolve anyway so subsequent scripts in queue are not held back
                };
            }

            if (!hasSrc) {
                liveScript.textContent = blockedScript.textContent;
            }

            blockedScript.parentNode.insertBefore(liveScript, blockedScript.nextSibling);

            if (!hasSrc) {
                resolve();
            }
        });
    }

    async function activatePermittedScripts() {
        // Serialize concurrent runs so sequential script dependencies are preserved
        if (isActivatingScripts) {
            pendingScriptActivation = true;
            return;
        }

        isActivatingScripts = true;

        try {
            // Wait until Geo-IP check resolves before activating scripts
            await geoResolvedPromise;

            do {
                pendingScriptActivation = false;

                if (isGeoBlocked) {
                    logWarn(
                        "[Tracking] Country (" + detectedCountry +
                        ") is restricted. Non-essential tracking scripts will not load."
                    );
                }
                if (isHostBlocked) {
                    logWarn(
                        "[Tracking] Hostname (" + window.location.hostname +
                        ") is blocked. Non-essential tracking scripts will not load."
                    );
                }

                // Support both standard data-consent scripts and AC custom code scripts
                var selector = 'script[type="text/plain"][data-consent], script[type="ac-code"]';
                var blockedScripts = Array.prototype.slice.call(document.querySelectorAll(selector));

                // Load scripts sequentially to respect script dependencies
                for (var i = 0; i < blockedScripts.length; i++) {
                    var script = blockedScripts[i];
                    if (script.getAttribute("data-consent-activated") === "true") {
                        continue;
                    }

                    // Optional per-script country block override: data-blocked-countries="CN,RU"
                    var scriptSpecificBlocks = script.getAttribute("data-blocked-countries");
                    if (scriptSpecificBlocks) {
                        var blockedList = scriptSpecificBlocks.split(",").map(function (c) {
                            return c.trim().toUpperCase();
                        });
                        if (detectedCountry && blockedList.indexOf(detectedCountry) !== -1) {
                            logInfo("[Tracking] Tag blocked specifically for country " + detectedCountry + ":", script);
                            continue;
                        }
                    }

                    var category = getScriptCategory(script);
                    if (consentAllows(category, currentConsent)) {
                        await activateScript(script);
                    }
                }
            } while (pendingScriptActivation);
        } finally {
            isActivatingScripts = false;
        }
    }

    // ========================================================================
    // 7. BANNER & MODAL UI LOGIC
    // ========================================================================
    function addVisibilityStyles() {
        if (document.getElementById("site-cookie-consent-styles")) {
            return;
        }

        var style = document.createElement("style");
        style.id = "site-cookie-consent-styles";
        style.textContent = [
            ".cookie-consent .cookie-banner[hidden],",
            ".cookie-consent .cookie-settings-modal[hidden] { display: none !important; }",
            ".cookie-consent .cookie-banner { z-index: 9998; }",
            ".cookie-consent .cookie-settings-modal { z-index: 9999; }",
            ".cookie-consent .cookie-sttings-close,",
            ".cookie-consent .cookie-settings-close { border: 0; padding: 0; background: transparent; color: inherit; }"
        ].join("\n");

        (document.head || document.documentElement).appendChild(style);
    }

    function setVisible(element, visible) {
        if (!element) return;

        element.hidden = !visible;
        element.setAttribute("aria-hidden", visible ? "false" : "true");

        if (visible) {
            element.classList.remove("is-hidden");
        } else {
            element.classList.add("is-hidden");
        }

        if ("inert" in element) {
            element.inert = !visible;
        }
    }

    function isModalOpen() {
        return Boolean(modal && !modal.hidden);
    }

    function isElementVisible(element) {
        if (!element || element.hidden || element.getAttribute("aria-hidden") === "true") {
            return false;
        }
        if (typeof window.getComputedStyle === "function") {
            var style = window.getComputedStyle(element);
            if (style.display === "none" || style.visibility === "hidden") {
                return false;
            }
        }
        return true;
    }

    function getFocusableElements() {
        if (!modal) return [];
        return Array.prototype.slice.call(
            modal.querySelectorAll(
                'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
            )
        ).filter(isElementVisible);
    }

    function openSettings(trigger) {
        if (!modal) return;

        var alreadyOpen = isModalOpen();
        if (!alreadyOpen) {
            previousFocus = trigger || document.activeElement;
            if (document.body) {
                originalBodyOverflow = document.body.style.overflow;
                document.body.style.overflow = "hidden";
            }
        }

        syncPreferenceInputs();
        setVisible(modal, true);
        if (root) {
            root.classList.add("cookie-modal-open");
        }

        var focusable = getFocusableElements();
        if (focusable.length) {
            focusable[0].focus();
        } else {
            var content = modal.querySelector(".cookie-settings-content");
            if (content) {
                content.setAttribute("tabindex", "-1");
                content.focus();
            }
        }
    }

    function closeSettings(restoreFocus) {
        if (!modal) return;

        var wasOpen = isModalOpen();
        setVisible(modal, false);
        if (root) {
            root.classList.remove("cookie-modal-open");
        }

        if (wasOpen && document.body) {
            document.body.style.overflow = originalBodyOverflow;
        }

        var canRestoreFocus =
            restoreFocus !== false &&
            previousFocus &&
            typeof previousFocus.focus === "function" &&
            (!banner || !banner.hidden || !banner.contains(previousFocus));

        if (canRestoreFocus) {
            previousFocus.focus();
        }

        previousFocus = null;
    }

    function syncPreferenceInputs() {
        if (!consentInputs) return;

        consentInputs.forEach(function (input) {
            var category = normalizeCategory(input.getAttribute("data-consent"));

            if (category === "functional") {
                input.checked = true;
                input.disabled = true;
                return;
            }

            if (category === "analytics") {
                input.checked = !isGeoBlocked && currentConsent.analytics === true;
                input.disabled = isGeoBlocked || input.dataset.originalDisabled === "true";
                if (isGeoBlocked) {
                    input.title = "Analytics is disabled in your region.";
                } else {
                    input.removeAttribute("title");
                }
                return;
            }

            if (category === "marketing") {
                input.checked = !isGeoBlocked && !gpcActive && currentConsent.marketing === true;
                input.disabled = isGeoBlocked || gpcActive || input.dataset.originalDisabled === "true";
                if (isGeoBlocked) {
                    input.title = "Advertising and personalization are disabled in your region.";
                } else if (gpcActive) {
                    input.title = "Advertising and personalization are disabled while your browser's Global Privacy Control signal is active.";
                } else {
                    input.removeAttribute("title");
                }
            }
        });
    }

    function applyConsent(nextConsent, source) {
        var input = nextConsent && typeof nextConsent === "object" ? nextConsent : {};

        var next = {
            functional: true,
            analytics: input.analytics === true,
            marketing: gpcActive ? false : input.marketing === true
        };

        var revokingAnalytics = hasGrantedOrActivated.analytics && !next.analytics;
        var revokingMarketing = hasGrantedOrActivated.marketing && !next.marketing;
        var needsReload = revokingAnalytics || revokingMarketing;

        currentConsent = storeConsent(next, source);
        hasStoredChoice = true;
        syncPreferenceInputs();
        setVisible(banner, false);
        closeSettings(true);

        // Update Consent Mode v2 (if Geo-IP is already resolved)
        updateGtagConsent(currentConsent);

        if (!next.analytics) {
            clearAnalyticsCookies();
        }

        // If user revoked a category that was already active/granted, reload cleanly
        // without starting new scripts right before teardown.
        if (needsReload) {
            window.location.reload();
            return;
        }

        // Fire allowed scripts if not geo-blocked
        activatePermittedScripts();
    }

    function readInputPreferences() {
        var preferences = createDefaultConsent();

        if (consentInputs) {
            consentInputs.forEach(function (input) {
                var category = normalizeCategory(input.getAttribute("data-consent"));
                if (category === "analytics") {
                    preferences.analytics = input.checked;
                } else if (category === "marketing") {
                    preferences.marketing = input.checked;
                }
            });
        }

        if (gpcActive) {
            preferences.marketing = false;
        }

        return preferences;
    }

    function setUpGpcUI() {
        if (bannerGpcNote) {
            bannerGpcNote.hidden = !gpcActive;
        }

        if (settingsOptions && gpcActive && !modalGpcNote) {
            modalGpcNote = document.createElement("p");
            modalGpcNote.className = "cookie-gpc-note cookie-gpc-note-modal";
            modalGpcNote.textContent = "Your browser's Global Privacy Control signal is active, so advertising and personalization remains disabled.";
            settingsOptions.parentNode.insertBefore(modalGpcNote, settingsOptions);
        }

        if (consentInputs) {
            consentInputs.forEach(function (input) {
                input.dataset.originalDisabled = input.disabled ? "true" : "false";
            });
        }
    }

    function bindCloseControl() {
        if (!root) return;
        var closeControl = root.querySelector(".cookie-sttings-close, .cookie-settings-close");
        if (!closeControl) return;

        var isNativeButton = closeControl.tagName === "BUTTON";
        if (!isNativeButton) {
            closeControl.setAttribute("role", "button");
            closeControl.setAttribute("tabindex", "0");
        }
        closeControl.setAttribute("aria-label", "Close cookie preferences");

        var svg = closeControl.querySelector("svg");
        if (svg) {
            svg.setAttribute("aria-hidden", "true");
            svg.setAttribute("focusable", "false");
        }

        closeControl.addEventListener("click", function (e) {
            e.preventDefault();
            closeSettings(true);
        });

        if (!isNativeButton) {
            closeControl.addEventListener("keydown", function (event) {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    closeSettings(true);
                }
            });
        }
    }

    function bindDocumentEvents() {
        var doNotSellButtons = document.querySelectorAll(".do-not-sell-share");
        Array.prototype.forEach.call(doNotSellButtons, function (btn) {
            btn.addEventListener("click", function (e) {
                e.preventDefault();
                applyConsent(
                    {
                        analytics: currentConsent.analytics,
                        marketing: false
                    },
                    "do-not-sell-or-share-opt-out"
                );
            });
        });

        var openSettingsButtons = document.querySelectorAll(".open-cookie-settings, .cookie-manage-preferences");
        Array.prototype.forEach.call(openSettingsButtons, function (btn) {
            btn.addEventListener("click", function (e) {
                e.preventDefault();
                openSettings(btn);
            });
        });
    }

    function bindRootEvents() {
        if (!root) return;

        var acceptAllButtons = root.querySelectorAll(".cookie-accept-all");
        Array.prototype.forEach.call(acceptAllButtons, function (btn) {
            btn.addEventListener("click", function (e) {
                e.preventDefault();
                applyConsent({ analytics: true, marketing: !gpcActive }, "accept-all");
            });
        });

        var rejectAllButtons = root.querySelectorAll(".cookie-reject-all");
        Array.prototype.forEach.call(rejectAllButtons, function (btn) {
            btn.addEventListener("click", function (e) {
                e.preventDefault();
                applyConsent({ analytics: false, marketing: false }, "reject-all");
            });
        });

        var savePreferencesButtons = root.querySelectorAll(".save-cookie-preferences");
        Array.prototype.forEach.call(savePreferencesButtons, function (btn) {
            btn.addEventListener("click", function (e) {
                e.preventDefault();
                applyConsent(readInputPreferences(), "saved-preferences");
            });
        });

        var cancelPreferencesButtons = root.querySelectorAll(".cancel-cookie-preferences");
        Array.prototype.forEach.call(cancelPreferencesButtons, function (btn) {
            btn.addEventListener("click", function (e) {
                e.preventDefault();
                closeSettings(true);
            });
        });

        var overlay = root.querySelector(".cookie-setting-overlay");
        if (overlay) {
            overlay.addEventListener("click", function () {
                closeSettings(true);
            });
        }

        document.addEventListener("keydown", function (event) {
            if (!isModalOpen()) return;

            if (event.key === "Escape") {
                event.preventDefault();
                closeSettings(true);
                return;
            }

            if (event.key === "Tab") {
                var focusable = getFocusableElements();
                if (!focusable.length) {
                    event.preventDefault();
                    return;
                }

                var first = focusable[0];
                var last = focusable[focusable.length - 1];

                if (event.shiftKey && document.activeElement === first) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && document.activeElement === last) {
                    event.preventDefault();
                    first.focus();
                }
            }
        });
    }

    // ========================================================================
    // 8. INITIALIZATION & LIFECYCLE
    // ========================================================================
    function initialize() {
        var savedConsent = getConsentFromStorage();

        if (savedConsent) {
            hasStoredChoice = true;
            currentConsent = savedConsent;
            if (gpcActive && currentConsent.marketing) {
                currentConsent.marketing = false;
                currentConsent.source = "global-privacy-control";
                currentConsent = storeConsent(currentConsent, "global-privacy-control");
            }
        } else if (!hasStoredChoice) {
            currentConsent = createDefaultConsent();
        }

        // Ensure Consent Mode v2 is synced (deduplicated if already pushed) and activate permitted scripts
        updateGtagConsent(currentConsent);
        activatePermittedScripts();

        // Bind document-level controls even on pages without the banner markup
        root = document.querySelector(".cookie-consent");
        modal = root ? root.querySelector(".cookie-settings-modal") : null;
        bindDocumentEvents();

        if (!root) {
            return;
        }

        banner = root.querySelector(".cookie-banner");
        settingsOptions = root.querySelector(".cookie-settings-options");
        consentInputs = Array.prototype.slice.call(root.querySelectorAll(".cookie-setting[data-consent]"));
        bannerGpcNote = root.querySelector(".cookie-banner .cookie-gpc-note");

        addVisibilityStyles();

        // Keep banner & modal hidden immediately to prevent flash while Geo-IP resolves
        setVisible(banner, false);
        setVisible(modal, false);

        setUpGpcUI();

        if (modal) {
            modal.setAttribute("role", "dialog");
            modal.setAttribute("aria-modal", "true");

            var modalTitle = modal.querySelector(".cookie-settings-title");
            if (modalTitle) {
                if (!modalTitle.id) {
                    modalTitle.id = "cookie-settings-title";
                }
                modal.setAttribute("aria-labelledby", modalTitle.id);
            }
        }

        if (banner) {
            banner.setAttribute("aria-label", "Cookie consent");
        }

        bindCloseControl();
        bindRootEvents();
        syncPreferenceInputs();

        // Determine banner visibility once geo check resolves
        geoResolvedPromise.then(function (geoResult) {
            if (CONFIG.hideBannerForBlockedCountries && geoResult.blocked) {
                setVisible(banner, false);
                setVisible(modal, false);
                return;
            }

            if (hasStoredChoice) {
                setVisible(banner, false);
            } else {
                setVisible(banner, true);
            }
        });
    }

    // ========================================================================
    // 9. EARLY RESOLUTION & PUBLIC API
    // ========================================================================
    // Start Geo-IP lookup immediately in parallel with HTML parsing
    initializeGeo();

    // Load saved preferences (or opt-out defaults) and initialize Google Consent Mode v2 early
    var earlySavedConsent = getConsentFromStorage();
    if (earlySavedConsent) {
        hasStoredChoice = true;
        currentConsent = earlySavedConsent;
        if (gpcActive && currentConsent.marketing) {
            currentConsent.marketing = false;
        }
    } else {
        currentConsent = createDefaultConsent();
    }
    initGtagConsentDefault(currentConsent);

    // Public API for custom buttons and browser console debugging
    window.SiteCookieConsent = {
        openPreferences: function () {
            if (modal) {
                openSettings(document.activeElement);
            }
        },
        getConsent: function () {
            return {
                functional: true,
                analytics: !isGeoBlocked && !isHostBlocked && currentConsent.analytics === true,
                marketing: !isGeoBlocked && !isHostBlocked && !gpcActive && currentConsent.marketing === true
            };
        },
        isHostBlocked: function () {
            return isHostBlocked;
        },
        setConsent: function (preferences) {
            applyConsent(preferences, "api");
        },
        getCountry: function () {
            return detectedCountry;
        },
        isCountryBlocked: function () {
            return isGeoBlocked;
        },
        getBlockedCountries: function () {
            return CONFIG.blockedCountries.slice();
        },
        setBlockedCountries: function (countries) {
            if (Array.isArray(countries)) {
                CONFIG.blockedCountries = countries.map(function (c) {
                    return String(c).trim().toUpperCase();
                });
                if (geoResolved && detectedCountry) {
                    var wasBlocked = isGeoBlocked;
                    isGeoBlocked = checkIsCountryBlocked(detectedCountry);
                    updateGtagConsent(currentConsent);
                    syncPreferenceInputs();
                    if (wasBlocked && !isGeoBlocked) {
                        activatePermittedScripts();
                    }
                }
            }
        },
        setDebug: function (enabled) {
            debugEnabled = Boolean(enabled);
        },
        reset: function () {
            try {
                window.localStorage.removeItem(CONFIG.storageKey);
            } catch (error) {
                // Ignore storage errors
            }
            deleteCookie(CONFIG.geoCookieName);
            clearAnalyticsCookies();
            window.location.reload();
        }
    };

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", initialize, { once: true });
    } else {
        initialize();
    }
})();
