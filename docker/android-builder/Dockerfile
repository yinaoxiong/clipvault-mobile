FROM reactnativecommunity/react-native-android:v20.1@sha256:88d93a9282e0f54f84cec7b979da6c5e3f20d87f5be246b75c231838be852fec

ENV ANDROID_HOME=/opt/android
ENV ANDROID_SDK_ROOT=/opt/android
ENV PATH=${ANDROID_HOME}/cmdline-tools/latest/bin:${ANDROID_HOME}/platform-tools:${ANDROID_HOME}/build-tools/36.0.0:${PATH}
ENV NODE_OPTIONS=--max-old-space-size=4096
ENV GRADLE_USER_HOME=/root/.gradle

RUN yes | sdkmanager --licenses >/dev/null && sdkmanager --install "build-tools;35.0.0"

WORKDIR /workspace
