function base64UrlToBytes(value) {
  const text = String(value || "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  const padded = text.padEnd(
    Math.ceil(text.length / 4) * 4,
    "=",
  );

  const binary = globalThis.atob(padded);

  return Uint8Array.from(
    binary,
    character => character.charCodeAt(0),
  );
}

function bytesToBase64Url(value) {
  if (value === null || value === undefined) {
    return null;
  }

  const bytes = value instanceof Uint8Array
    ? value
    : new Uint8Array(value);

  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return globalThis.btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function passkeysSupported(expectedOrigin = "") {
  let canonicalOrigin = true;

  if (expectedOrigin) {
    try {
      canonicalOrigin =
        globalThis.location?.origin
        === new URL(expectedOrigin).origin;
    } catch {
      canonicalOrigin = false;
    }
  }

  return Boolean(
    canonicalOrigin
    && globalThis.isSecureContext
    && globalThis.PublicKeyCredential
    && globalThis.navigator?.credentials,
  );
}

export function registrationOptionsFromJson(options) {
  return {
    ...options,

    challenge: base64UrlToBytes(
      options.challenge,
    ),

    user: {
      ...options.user,
      id: base64UrlToBytes(
        options.user.id,
      ),
    },

    excludeCredentials:
      (options.excludeCredentials || []).map(
        credential => ({
          ...credential,
          id: base64UrlToBytes(
            credential.id,
          ),
        }),
      ),
  };
}

export function authenticationOptionsFromJson(options) {
  return {
    ...options,

    challenge: base64UrlToBytes(
      options.challenge,
    ),

    allowCredentials:
      (options.allowCredentials || []).map(
        credential => ({
          ...credential,
          id: base64UrlToBytes(
            credential.id,
          ),
        }),
      ),
  };
}

export function registrationCredentialToJson(
  credential,
) {
  return {
    id: credential.id,

    rawId: bytesToBase64Url(
      credential.rawId,
    ),

    response: {
      clientDataJSON: bytesToBase64Url(
        credential.response.clientDataJSON,
      ),

      attestationObject: bytesToBase64Url(
        credential.response.attestationObject,
      ),

      transports:
        credential.response.getTransports?.()
        || [],
    },

    type: credential.type,

    clientExtensionResults:
      credential.getClientExtensionResults?.()
      || {},

    authenticatorAttachment:
      credential.authenticatorAttachment
      || undefined,
  };
}

export function authenticationCredentialToJson(
  credential,
) {
  return {
    id: credential.id,

    rawId: bytesToBase64Url(
      credential.rawId,
    ),

    response: {
      clientDataJSON: bytesToBase64Url(
        credential.response.clientDataJSON,
      ),

      authenticatorData: bytesToBase64Url(
        credential.response.authenticatorData,
      ),

      signature: bytesToBase64Url(
        credential.response.signature,
      ),

      userHandle: bytesToBase64Url(
        credential.response.userHandle,
      ),
    },

    type: credential.type,

    clientExtensionResults:
      credential.getClientExtensionResults?.()
      || {},

    authenticatorAttachment:
      credential.authenticatorAttachment
      || undefined,
  };
}

export async function createPasskey(optionsJson) {
  if (!passkeysSupported()) {
    throw new Error(
      "Passkeys are not available in this browser.",
    );
  }

  const credential =
    await globalThis.navigator.credentials.create({
      publicKey:
        registrationOptionsFromJson(
          optionsJson,
        ),
    });

  if (!credential) {
    throw new Error(
      "Passkey creation did not complete.",
    );
  }

  return registrationCredentialToJson(
    credential,
  );
}

export async function getPasskey(optionsJson) {
  if (!passkeysSupported()) {
    throw new Error(
      "Passkeys are not available in this browser.",
    );
  }

  const credential =
    await globalThis.navigator.credentials.get({
      publicKey:
        authenticationOptionsFromJson(
          optionsJson,
        ),
    });

  if (!credential) {
    throw new Error(
      "Passkey sign-in did not complete.",
    );
  }

  return authenticationCredentialToJson(
    credential,
  );
}
