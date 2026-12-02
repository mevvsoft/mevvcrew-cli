'use strict';
/* Pinned publisher keys for skill packs (spec 5.22). Each entry is the text of a minisign public key file
 * ("untrusted comment: minisign public key <ID>\n<base64>"). The server pins the same list (lib/skills/keys.js).
 * Legacy key EE70E6A9F04B0489 remains pinned so previously signed indexes still verify; key D13093E56138B691 is the
 * active signing key. Revoked key ids are listed in the signed index and refused even while still pinned here. */
const PUBLISHER_KEYS = [
  "untrusted comment: minisign public key EE70E6A9F04B0489\nRWSJBEvwqeZw7mw9XQN1idD/X9rhS4AXaKPcGqbe67uktTFI/iKZPw7v\n",
  "untrusted comment: minisign public key D13093E56138B691\nRWSRtjhh5ZMw0VkCt/PQRSlFcvNeC2NkxzIOQVqUSg9j3DFiPBfLoe3S\n",
];

module.exports = { PUBLISHER_KEYS };
