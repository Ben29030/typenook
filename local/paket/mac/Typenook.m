// Startet Typenook auf dem Mac und hält es, bis man es im Dock beendet. Das ersetzt das schwarze Fenster von Windows.
// Alles Weitere macht starter.mjs. Ausgaben stehen in ~/Library/Logs/Typenook.log.
#import <Cocoa/Cocoa.h>

static const int NEUSTART = 75; // zum Beispiel nach einem Update, siehe start.mjs

@interface Starter : NSObject <NSApplicationDelegate>
@property(strong) NSTask *dienst;
@property(strong) NSPipe *leitung; // bleibt offen, solange dieses Programm läuft. Schließt sie sich, endet der Dienst.
@property BOOL endet;
@end

@implementation Starter

- (NSURL *)protokoll {
  NSURL *library = [NSFileManager.defaultManager URLsForDirectory:NSLibraryDirectory inDomains:NSUserDomainMask].firstObject;
  return [library URLByAppendingPathComponent:@"Logs/Typenook.log"];
}

- (NSTask *)aufgabe:(NSDictionary *)mehr {
  NSString *programm = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"programm"];
  NSTask *task = [NSTask new];
  task.executableURL = [NSURL fileURLWithPath:[programm stringByAppendingPathComponent:@"node/bin/node"]];
  task.arguments = @[ [programm stringByAppendingPathComponent:@"starter.mjs"], @"start" ];
  task.currentDirectoryURL = NSFileManager.defaultManager.homeDirectoryForCurrentUser;
  NSMutableDictionary *umgebung = [NSProcessInfo.processInfo.environment mutableCopy];
  [umgebung addEntriesFromDictionary:mehr];
  task.environment = umgebung;
  return task;
}

- (void)melde:(NSString *)titel text:(NSString *)text {
  [NSApp activateIgnoringOtherApps:YES];
  NSAlert *alert = [NSAlert new];
  alert.messageText = titel;
  alert.informativeText = text;
  [alert runModal];
}

- (void)starte {
  NSURL *datei = self.protokoll;
  [NSFileManager.defaultManager createDirectoryAtURL:datei.URLByDeletingLastPathComponent withIntermediateDirectories:YES attributes:nil error:nil];
  [NSFileManager.defaultManager createFileAtPath:datei.path contents:nil attributes:@{NSFilePosixPermissions : @0600}];
  NSFileHandle *ausgabe = [NSFileHandle fileHandleForWritingAtPath:datei.path] ?: NSFileHandle.fileHandleWithNullDevice;
  NSTask *task = [self aufgabe:@{@"TYPENOOK_NEUSTART" : @"1", @"TYPENOOK_LEITUNG" : @"1"}];
  self.leitung = [NSPipe pipe];
  task.standardInput = self.leitung;
  task.standardOutput = ausgabe;
  task.standardError = ausgabe;
  task.terminationHandler = ^(NSTask *fertig) {
    dispatch_async(dispatch_get_main_queue(), ^{ [self beendet:fertig.terminationStatus]; });
  };
  self.dienst = task;
  NSError *fehler;
  if ([task launchAndReturnError:&fehler]) return;
  self.dienst = nil;
  [self melde:@"Typenook lässt sich nicht starten" text:fehler.localizedDescription];
  [NSApp terminate:nil];
}

- (void)beendet:(int)code {
  self.dienst = nil;
  if (self.endet) return [NSApp replyToApplicationShouldTerminate:YES];
  if (code == NEUSTART) return [self starte];
  if (code != 0) {
    NSString *text = [NSString stringWithContentsOfURL:self.protokoll encoding:NSUTF8StringEncoding error:nil] ?: @"";
    text = [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (text.length > 600) text = [@"…" stringByAppendingString:[text substringFromIndex:text.length - 600]];
    [self melde:@"Typenook wurde unerwartet beendet" text:text];
  }
  // Code 0: Typenook lief schon und ist jetzt im Browser offen.
  [NSApp terminate:nil];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
  NSNumber *gesperrt;
  [NSBundle.mainBundle.bundleURL getResourceValue:&gesperrt forKey:NSURLVolumeIsReadOnlyKey error:nil];
  // Vom Abbild und direkt aus „Downloads“ startet macOS Programme an einem wechselnden Ort.
  if (gesperrt.boolValue || [NSBundle.mainBundle.bundlePath containsString:@"/AppTranslocation/"]) {
    [self melde:@"Bitte zuerst in „Programme“ ziehen" text:@"Ziehe Typenook im Finder in den Ordner „Programme“ und starte es von dort."];
    return [NSApp terminate:nil];
  }
  [self starte];
}

/** Klick auf das Symbol im Dock: Der zweite Aufruf findet das laufende Typenook und öffnet es im Browser. */
- (void)oeffne:(id)sender {
  if (!self.dienst) return;
  NSTask *task = [self aufgabe:@{}];
  task.standardInput = NSFileHandle.fileHandleWithNullDevice;
  task.standardOutput = NSFileHandle.fileHandleWithNullDevice;
  task.standardError = NSFileHandle.fileHandleWithNullDevice;
  [task launchAndReturnError:nil];
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)app hasVisibleWindows:(BOOL)visible {
  [self oeffne:nil];
  return NO;
}

- (NSMenu *)applicationDockMenu:(NSApplication *)app {
  NSMenu *menu = [NSMenu new];
  [menu addItemWithTitle:@"Im Browser öffnen" action:@selector(oeffne:) keyEquivalent:@""].target = self;
  return menu;
}

- (void)zeigeProtokoll:(id)sender {
  [NSWorkspace.sharedWorkspace openURL:self.protokoll];
}

- (void)zeigeAnleitung:(id)sender {
  [NSWorkspace.sharedWorkspace openURL:[NSBundle.mainBundle URLForResource:@"LIESMICH" withExtension:@"txt"]];
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)app {
  if (!self.dienst) return NSTerminateNow;
  if (!self.endet) {
    self.endet = YES;
    [self.dienst interrupt]; // speichert den Verlauf und beendet TeX
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 8 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{ [self.dienst terminate]; });
  }
  return NSTerminateLater;
}

@end

int main(void) {
  @autoreleasepool {
    NSApplication *app = NSApplication.sharedApplication;
    Starter *starter = [Starter new];
    app.delegate = starter;
    app.activationPolicy = NSApplicationActivationPolicyRegular;
    NSMenu *menu = [NSMenu new];
    [menu addItemWithTitle:@"Über Typenook" action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
    [menu addItem:NSMenuItem.separatorItem];
    [menu addItemWithTitle:@"Im Browser öffnen" action:@selector(oeffne:) keyEquivalent:@"o"].target = starter;
    [menu addItemWithTitle:@"Anleitung" action:@selector(zeigeAnleitung:) keyEquivalent:@""].target = starter;
    [menu addItemWithTitle:@"Protokoll anzeigen" action:@selector(zeigeProtokoll:) keyEquivalent:@""].target = starter;
    [menu addItem:NSMenuItem.separatorItem];
    [menu addItemWithTitle:@"Typenook beenden" action:@selector(terminate:) keyEquivalent:@"q"];
    app.mainMenu = [NSMenu new];
    [app.mainMenu addItemWithTitle:@"Typenook" action:nil keyEquivalent:@""].submenu = menu;
    [app run];
  }
  return 0;
}
