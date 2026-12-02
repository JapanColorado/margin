import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

// Commit count of HEAD (CI checks out full history, so local and CI builds agree); 1 outside git.
val gitCommitCount: Int = runCatching {
    providers.exec { commandLine("git", "rev-list", "--count", "HEAD") }
        .standardOutput.asText.get().trim().toInt()
}.getOrDefault(1)

android {
    namespace = "dev.russell.crucible"
    compileSdk = 35

    defaultConfig {
        applicationId = "dev.russell.crucible"
        minSdk = 26
        targetSdk = 35
        // Every push to main that changes the app publishes a release (../.github/workflows/android.yml),
        // so the version tracks the commit count. Bump the base versionName by hand for notable changes.
        versionCode = gitCommitCount
        versionName = "0.2.0.$gitCommitCount"
    }

    // Release signing: gitignored keystore.properties (storeFile, storePassword, keyAlias, keyPassword).
    // Absent => the release APK is debug-signed.
    val keystoreProps = rootProject.file("keystore.properties")
        .takeIf { it.exists() }
        ?.let { f -> Properties().apply { f.inputStream().use { load(it) } } }
    signingConfigs {
        if (keystoreProps != null) {
            create("release") {
                storeFile = file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            // Installs beside the release build, with its own data. Its network security config
            // (src/debug/res/xml) also allows plain http, for a test server on the emulator's host.
            // No fixed server: setup asks for a throwaway one (CLAUDE.md, "Testing").
            applicationIdSuffix = ".debug"
            buildConfigField("String", "SERVER", "\"\"")
        }
        release {
            // The one server a release talks to: the VPS, behind Cloudflare Access (signed in by an
            // emailed code, in the WebView). Setup asks for nothing but notifications.
            buildConfigField("String", "SERVER", "\"https://crucible.rdwhite.fyi\"")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures {
        compose = true
        buildConfig = true
    }
}

dependencies {
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.material3)
    implementation(libs.core.ktx)
    implementation(libs.activity.compose)
    implementation(libs.webkit)
    implementation(libs.work.runtime)
    testImplementation(libs.junit)
}
