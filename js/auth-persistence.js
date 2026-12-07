// Keeps the user signed in across app launches, and makes the start-up sign-in check instant.
//
// Out of the box, Blazor's AuthenticationService.js (oidc-client) has two habits that made the
// app ask for a login far too often and sit on "Checking your sign-in…" for ages:
//
//  1. It keeps the signed-in user (including Cognito's refresh token) in sessionStorage, which
//     the browser throws away whenever the tab or installed PWA is closed. Every fresh launch
//     therefore started with no tokens at all.
//  2. On every page load it runs a "silent sign-in". With no refresh token that means a hidden
//     iframe to Cognito with prompt=none. Cognito's login pages refuse to be framed, so the
//     iframe never answers and oidc-client gives up only after its 10 second timeout, after
//     which the app redirects to the login page anyway.
//
// This file patches the user manager the library creates, before Blazor starts it:
//
//  - The user is stored in localStorage instead, so the refresh token survives a relaunch.
//  - A stored access token that is still valid is used as is: no network call on start-up.
//  - An expired one is renewed with a single call to Cognito's token endpoint.
//  - The iframe is never tried. Without a refresh token the silent sign-in fails at once, and
//    the app goes straight to the login page instead of waiting ten seconds first.
//  - When Cognito rejects the refresh token (expired or revoked) the stored user is dropped, so
//    the app then asks for a login. Being offline, or a Cognito outage, keeps the user.
//
// It must load after AuthenticationService.js and before blazor.webassembly.js.
(function () {
    "use strict";

    // oidc-client's own WebStorageStateStore uses this prefix too; agentOrange.clearOidcSession
    // removes every "oidc." key on logout, from both storages.
    var prefix = "oidc.";

    // Treat a token this close to expiry as expired, so it is not sent just as it lapses.
    var expiryMarginSeconds = 60;

    var persistentUserStore = {
        set: function (key, value) {
            localStorage.setItem(prefix + key, value);
            return Promise.resolve();
        },
        get: function (key) {
            return Promise.resolve(localStorage.getItem(prefix + key));
        },
        remove: function (key) {
            var value = localStorage.getItem(prefix + key);
            localStorage.removeItem(prefix + key);
            return Promise.resolve(value);
        },
        getAllKeys: function () {
            var keys = [];
            for (var i = 0; i < localStorage.length; i++) {
                var key = localStorage.key(i);
                if (key && key.indexOf(prefix) === 0) {
                    keys.push(key.substring(prefix.length));
                }
            }
            return Promise.resolve(keys);
        }
    };

    // Carry a session from the old sessionStorage location over, so whoever is signed in when
    // this ships is not logged out by it.
    function migrateSessionStorageUser() {
        for (var i = 0; i < sessionStorage.length; i++) {
            var key = sessionStorage.key(i);
            if (key && key.indexOf(prefix + "user:") === 0 && localStorage.getItem(key) === null) {
                localStorage.setItem(key, sessionStorage.getItem(key));
            }
        }
    }

    // oidc-client's token call rejects with a plain Error: its message is the OAuth error code
    // ("invalid_grant" for an expired or revoked refresh token), "Network Error" when offline,
    // or "<status text> (<status>)" for other HTTP failures. Only a lost connection or a Cognito
    // outage says nothing about the refresh token; anything else means it is no good.
    function isTransientFailure(error) {
        var message = (error && error.message) || "";
        return message === "Network Error" || /\(5\d\d\)$/.test(message);
    }

    var service = window.AuthenticationService;
    if (!service || typeof service.createUserManagerCore !== "function") {
        console.warn("auth-persistence: AuthenticationService.createUserManagerCore not found; "
            + "the sign-in will not persist across app launches.");
        return;
    }

    var createUserManagerCore = service.createUserManagerCore;
    service.createUserManagerCore = function (settings) {
        try {
            migrateSessionStorageUser();
        } catch (e) {
            // Storage can be unavailable (private mode quotas); the app still works per session.
        }

        settings.userStore = persistentUserStore;
        var userManager = createUserManagerCore.call(this, settings);
        var signinSilent = userManager.signinSilent.bind(userManager);

        userManager.signinSilent = async function (args) {
            var user = await userManager.getUser();

            if (user && user.access_token && user.expires_in > expiryMarginSeconds) {
                return user;
            }

            if (!user || !user.refresh_token) {
                throw new Error("No refresh token stored; an interactive sign-in is needed.");
            }

            try {
                return await signinSilent(args);
            } catch (error) {
                if (!isTransientFailure(error)) {
                    await userManager.removeUser();
                }
                throw error;
            }
        };

        return userManager;
    };
})();
