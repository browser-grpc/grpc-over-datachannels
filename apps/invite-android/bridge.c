#include <jni.h>
#include "Bridge.h"

// dc_rpc executes synchronously on the caller's background thread.
static _Thread_local JNIEnv *env;
static _Thread_local jobject owner;
static _Thread_local jmethodID event;

static void notify(int kind, const char *message) {
    if ((*env)->ExceptionCheck(env)) return;
    jstring text = (*env)->NewStringUTF(env, message);
    if (text) {
        (*env)->CallVoidMethod(env, owner, event, kind, text);
        (*env)->DeleteLocalRef(env, text);
    }
}

JNIEXPORT jstring JNICALL Java_org_browsergrpc_direct_Main_menu(JNIEnv *e, jobject self) {
    return (*e)->NewStringUTF(e, dc_methods());
}

JNIEXPORT void JNICALL Java_org_browsergrpc_direct_Main_call(JNIEnv *e, jobject self,
        jstring invite, jstring stun, jstring token, jstring path, jstring input, jstring turn) {
    jstring args[] = { invite, stun, token, path, input, turn };
    const char *s[6] = {0};
    env = e;
    owner = self;
    event = (*e)->GetMethodID(e, (*e)->GetObjectClass(e, self), "receive", "(ILjava/lang/String;)V");
    if (!event) goto done;
    for (int i=0; i<6; ++i) {
        s[i] = (*e)->GetStringUTFChars(e, args[i], NULL);
        if (!s[i]) goto done;
    }
    dc_rpc(s[0], s[1], s[2], s[3], s[4], s[5], notify);
done:
    for (int i=0; i<6; ++i)
        if (s[i]) (*e)->ReleaseStringUTFChars(e, args[i], s[i]);
    owner = NULL;
    env = NULL;
}
