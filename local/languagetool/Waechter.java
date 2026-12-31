import org.languagetool.server.HTTPServer;

/**
 * Startet LanguageTool und beendet es, sobald die Standardeingabe schließt. Das passiert auch, wenn Typenook hart
 * beendet wird, denn das Betriebssystem schließt dann die Leitung. Übersetzt von scripts/build-local-languagetool.
 */
public final class Waechter {
  public static void main(String[] args) throws Exception {
    Thread waiting = new Thread(() -> {
      try {
        while (System.in.read() >= 0) {}
      } catch (java.io.IOException closed) {
        // gleichbedeutend mit dem Ende der Leitung
      }
      Runtime.getRuntime().halt(0);
    });
    waiting.setDaemon(true);
    waiting.start();
    HTTPServer.main(args);
  }
}
