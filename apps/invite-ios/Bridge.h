// Returned menu lives for the process lifetime. Copy callback data immediately.
const char *dc_methods(void);
void dc_rpc(const char *invite, const char *stun_servers, const char *token,
            const char *method, const char *payloads, const char *turn,
            void (*event)(int kind, const char *message));
