function createLiveConfig({ systemPrompt }) {
  return {
    responseModalities: ["AUDIO"],
    realtimeInputConfig: {
      automaticActivityDetection: {
        disabled: false,
        startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
        endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
        prefixPaddingMs: 40,
        silenceDurationMs: 600,
      },
      activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
      turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY",
    },
    systemInstruction: {
      parts: [{ text: systemPrompt }],
    },
  };
}

module.exports = { createLiveConfig };
