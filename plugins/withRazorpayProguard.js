const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod } = require("expo/config-plugins");

const RAZORPAY_PROGUARD_MARKER = "# BEGIN react-native-razorpay keep rules";
const RAZORPAY_PROGUARD_BLOCK = `${RAZORPAY_PROGUARD_MARKER}
-keepattributes *Annotation*
-dontwarn com.razorpay.**
-keep class com.razorpay.** {*;}
-optimizations !method/inlining/
-keepclasseswithmembers class * {
    public void onPayment*(...);
}
# END react-native-razorpay keep rules
`;

/**
 * Expo config plugin ensuring official Razorpay ProGuard keep rules are appended
 * idempotently to `android/app/proguard-rules.pro` during `expo prebuild`.
 */
function withRazorpayProguard(config) {
  return withDangerousMod(config, [
    "android",
    async (modConfig) => {
      const proguardPath = path.join(
        modConfig.modRequest.platformProjectRoot,
        "app",
        "proguard-rules.pro"
      );
      let existing = "";
      if (fs.existsSync(proguardPath)) {
        existing = fs.readFileSync(proguardPath, "utf8");
      }
      if (!existing.includes(RAZORPAY_PROGUARD_MARKER)) {
        const prefix =
          existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
        fs.writeFileSync(
          proguardPath,
          `${existing}${prefix}${RAZORPAY_PROGUARD_BLOCK}`,
          "utf8"
        );
      }
      return modConfig;
    },
  ]);
}

module.exports = withRazorpayProguard;
