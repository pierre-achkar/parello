public enum ReadyNotice {
    public static func body(for what: String) -> String? {
        switch what {
        case "local-ai": return "Local AI is ready."
        case "speech": return "Offline speech is ready."
        default: return nil
        }
    }
}
