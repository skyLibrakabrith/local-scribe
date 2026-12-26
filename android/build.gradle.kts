// 根构建脚本：只声明插件版本，子模块应用
plugins {
    id("com.android.application") version "8.7.3" apply false
    id("org.jetbrains.kotlin.android") version "2.0.21" apply false
    id("org.jetbrains.kotlin.plugin.serialization") version "2.0.21" apply false
    // Kotlin 2.0+ 的 Compose 编译器是独立 Gradle 插件，必须显式声明
    id("org.jetbrains.kotlin.plugin.compose") version "2.0.21" apply false
}
