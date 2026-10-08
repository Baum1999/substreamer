// Auto-applied mock for the `react-native-webrtc` native module under Jest
// (its native counterpart has no bridge in the test env, and the real module
// crashes on import with `new NativeEventEmitter() requires a non-null
// argument`). RTCPeerConnection throws on construction instead — exactly how
// isWebRtcAvailable() detects "native module missing" on a real device
// without the module, so LivesyncMesh.create() falls back to null (Relay
// only). Tests exercising the mesh itself override this via their own
// jest.mock to a full fake (see src/test-utils/fakeWebRtc.ts).
class RTCPeerConnection {
  constructor() {
    throw new Error('react-native-webrtc native module not available in tests');
  }
}

module.exports = { RTCPeerConnection };
