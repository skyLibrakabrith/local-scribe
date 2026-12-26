plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.serialization")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "com.localscribe.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.localscribe.app"
        minSdk = 24
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
        resourceConfigurations += listOf("zh", "en")
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = false
            // 可选签名：在 GitHub Actions 里用 Secrets 注入，未配置时构建产物为未签名
            val storeFilePath: String? = System.getenv("LOCALSCRIBE_KEYSTORE")
            if (!storeFilePath.isNullOrBlank()) {
                signingConfig = signingConfigs.create("release") {
                    storeFile = file(storeFilePath)
                    storePassword = System.getenv("LOCALSCRIBE_KEYSTORE_PASSWORD") ?: ""
                    keyAlias = System.getenv("LOCALSCRIBE_KEY_ALIAS") ?: ""
                    keyPassword = System.getenv("LOCALSCRIBE_KEY_PASSWORD") ?: ""
                }
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    packaging {
        resources.excludes += setOf(
            "/META-INF/{AL2.0,LGPL2.1}",
            "META-INF/DEPENDENCIES",
        )
    }
}

dependencies {
    // ---- Compose（三合一界面）----
    implementation(platform("androidx.compose:compose-bom:2024.10.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.compose.runtime:runtime")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.6")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.6")
    implementation("androidx.navigation:navigation-compose:2.8.3")
    implementation("androidx.core:core-ktx:1.13.1")

    // ---- 网络（只做文本/控制/状态）----
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    // ---- JSON ----
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")

    // ---- bzip2/tar 解包（模型以 tar.bz2 分发）----
    implementation("org.apache.commons:commons-compress:1.26.2")

    // ---- 二维码：生成 + 扫描 ----
    implementation("com.google.zxing:core:3.5.3")
    implementation("androidx.camera:camera-core:1.4.0")
    implementation("androidx.camera:camera-camera2:1.4.0")
    implementation("androidx.camera:camera-lifecycle:1.4.0")
    implementation("androidx.camera:camera-view:1.4.0")

    // ---- 端侧 ASR：sherpa-onnx 的 Android 产物不在 Maven Central ----
    // 这里使用仓库内自带的 AAR（android/app/libs/sherpa-onnx-2.0.4.aar），
    // 它包含 Kotlin 绑定 classes.jar 与四个 ABI 的 .so；不含任何模型文件。
    implementation(files("libs/sherpa-onnx-2.0.4.aar"))
}
