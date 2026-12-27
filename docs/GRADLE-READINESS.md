# Gradle readiness

Gradle is not supported as a runner yet: `stack: gradle` fails closed.

## Protected paths

`policy-base` treats these as whole-file policy paths, at any directory depth:

- `build.gradle`, `build.gradle.kts`
- `settings.gradle`, `settings.gradle.kts`
- `*.gradle` and `*.gradle.kts` (any other Gradle script, e.g. init scripts)
- `gradle/**` (including the wrapper and the whole `libs.versions.toml`)
- `gradlew`, `gradlew.bat`
- `gradle.properties`
- `buildSrc/**`

## Grant rule

Any change to a Gradle build file, including the whole `libs.versions.toml`, needs
`policy-change-approved` (plus the owner approval on the head SHA). It never uses
`deps-approved`. This also applies when Gradle files are added to a Maven repo.

## Reports

The gates read standard reports: JUnit XML, `jacoco.xml`, and the PIT `mutations.xml`.
The code that reads reports is separate from the code that runs the build.
