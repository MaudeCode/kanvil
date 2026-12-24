import { createSearchDelay, previousSearch } from "@kanvil/client";
import { MenuView, type MenuAction } from "@expo/ui/community/menu";
import { nativeMenuSymbol } from "./native-menu-symbols.ts";
import SegmentedControl from "@expo/ui/community/segmented-control";
import { inlineItemCount, pinnedSection } from "./pane-layout.ts";
import { markdownTokenizer } from "./markdown.ts";
import { ticketScheduleText } from "@kanvil/contracts/schedule";
import { tintedSurface } from "@kanvil/contracts/themes";
import { LegendList, type LegendListProps, type LegendListRef } from "@legendapp/list/react-native";
import {
  lazy,
  Suspense,
  createElement,
  isValidElement,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useId,
  type ComponentProps,
  type ComponentRef,
  type ReactNode,
} from "react";
import {
  ActivityIndicator,
  InputAccessoryView,
  Switch,
  I18nManager,
  Button as SystemButton,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useColorScheme,
  useWindowDimensions,
  type ViewStyle,
  type StyleProp,
} from "react-native";
import {
  ReservedRegionsProvider,
  useReservedRegions,
  type ReservedRegion,
} from "react-native-reserved-regions";
import { usableViewport } from "./pane-layout.ts";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { SafeAreaProvider } from "react-native-safe-area-context";
import {
  NavigationContainer,
  NavigationIndependentTree,
  DefaultTheme,
  DarkTheme,
  useNavigation,
  useNavigationContainerRef,
  NavigationContext,
} from "@react-navigation/native";
import {
  createNativeStackNavigator,
  type NativeStackHeaderItem,
  type NativeStackHeaderItemMenu,
  type NativeStackNavigationOptions,
} from "@react-navigation/native-stack";
import {
  HeaderButton,
  createHeaderAction,
  createHeaderFallback,
  type HeaderAction,
} from "./navigation-actions.tsx";
import { agentName } from "@kanvil/contracts/agents";
import { markdownIcons } from "@kanvil/contracts/icons";
import { ProjectIcon } from "./project-icon.tsx";
import {
  AgentSymbol,
  PropertyValue,
  TicketTag,
  TicketGlyph,
  useTicketCatalog,
  useStatusTone,
  propertyDescription,
} from "./ticket-values.tsx";
export { PropertyValue, TicketGlyph, UserAvatar } from "./ticket-values.tsx";
import { useNativePalette } from "./theme.ts";
import { AccountImage } from "./image.tsx";
import {
  formats,
  markdownFormats,
  formatMarkdown,
  type MarkdownFormat,
} from "@kanvil/contracts/markdown";
import Ionicons from "@expo/vector-icons/Ionicons";
import Svg, { Path } from "react-native-svg";
import DateTimePicker from "@react-native-community/datetimepicker";
import { Renderer, useMarkdown } from "react-native-marked";
import { brandMark } from "@kanvil/contracts/theme";
import { useQuery } from "@tanstack/react-query";
import { useConnection, useAllProjects, useNow, LiveStatus } from "./data.tsx";
import { AfterSheet } from "./navigation.ts";
import {
  closedStates,
  errorMessage,
  formatReadinessSummary,
  ApiError,
  mentionScheme,
  isPresetColor,
  projectIconColors,
  readinessRowItems,
  type Readiness,
  type Ticket,
  type CustomField,
  type CustomFieldValue,
} from "@kanvil/contracts";
import { activeLocale, formatDate, formatNumber, formatList, t } from "@kanvil/contracts/i18n";
// Shared UI glyphs decorate controls whose text already provides their accessible name.
function DecorativeIcon(props: ComponentProps<typeof Ionicons>) {
  return (
    <Ionicons
      {...props}
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    />
  );
}
export const usePalette = useNativePalette;
type SheetRoutes = { Hidden: undefined; Sheet: undefined };
const SheetStack = createNativeStackNavigator<SheetRoutes>();
type ButtonAction = HeaderAction;
const FormAction = createContext<((action: ButtonAction | undefined) => void) | null>(null);
const InsetsConsumed = createContext(false);
const PaddedContent = createContext(false);
const ScrollingHeader = createContext<ReactNode>(null);
const ScrollEdgeAttachment = createContext<(() => void) | null>(null);
// A tab's first screen names itself in its content, where the title scrolls away with the list;
// its bar keeps only actions.
export const ScreenTitle = createContext<string | null>(null);
const ScrollHeaderInset = createContext(0);
const SidebarSurface = createContext(false);
export const ManualScrollInsets = createContext(false);

function useScrollEdgeAttachment(onLayout: ComponentProps<typeof ScrollView>["onLayout"]) {
  const attach = useContext(ScrollEdgeAttachment),
    attached = useRef(false);
  useLayoutEffect(() => {
    if (attached.current) attach?.();
  }, [attach]);
  return useCallback<NonNullable<typeof onLayout>>(
    (event) => {
      if (!attached.current && attach) {
        attached.current = true;
        attach();
      }
      onLayout?.(event);
    },
    [attach, onLayout],
  );
}
const scrollInsetsDefaults: Pick<
  ComponentProps<typeof ScrollView>,
  | "contentInsetAdjustmentBehavior"
  | "automaticallyAdjustKeyboardInsets"
  | "automaticallyAdjustsScrollIndicatorInsets"
> = {
  contentInsetAdjustmentBehavior: "automatic",
  automaticallyAdjustKeyboardInsets: true,
  automaticallyAdjustsScrollIndicatorInsets: true,
};
function useScrollInsets(horizontal = false) {
  const manual = useContext(ManualScrollInsets),
    sidebar = useContext(SidebarSurface),
    headerInset = useContext(ScrollHeaderInset),
    safe = useSafeAreaInsets();
  const top = manual && !horizontal ? headerInset : 0;
  return {
    manual,
    top,
    props: manual
      ? {
          contentInsetAdjustmentBehavior: "never" as const,
          automaticallyAdjustContentInsets: false,
          automaticallyAdjustsScrollIndicatorInsets: false,
          contentInset: { top: 0, bottom: safe.bottom },
          scrollIndicatorInsets: {
            top,
            bottom: safe.bottom,
            right: sidebar ? 8 : 0,
          },
        }
      : {},
  };
}

const ViewportContext = createContext<{
  bounds: { width: number; height: number };
  regions: readonly ReservedRegion[];
} | null>(null);
export function useNativeViewport() {
  const viewport = useContext(ViewportContext);
  if (!viewport) throw new Error("A native viewport requires Screen");
  return viewport;
}
// Shared by ordinary screens and list/detail panes; coordinates remain physical in RTL.
export function ViewportPane({
  children,
  rect,
  viewportWidth,
  visible = true,
  inheritHeader = true,
  sidebar,
  manualInsets,
  insetHeader = false,
}: {
  children: ReactNode;
  rect: ReservedRegion["frame"];
  viewportWidth: number;
  visible?: boolean;
  inheritHeader?: boolean;
  sidebar?: boolean;
  manualInsets?: boolean;
  insetHeader?: boolean;
}) {
  const headerInset = useContext(ScrollHeaderInset);
  const scrollingHeader = useContext(ScrollingHeader);
  const inheritedSidebar = useContext(SidebarSurface),
    inheritedManual = useContext(ManualScrollInsets),
    color = usePalette();
  const top = Math.max(0, headerInset - rect.y);
  return (
    <View
      pointerEvents={visible ? "auto" : "none"}
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? "auto" : "no-hide-descendants"}
      style={{
        position: "absolute",
        start: I18nManager.isRTL ? viewportWidth - rect.x - rect.width : rect.x,
        top: rect.y,
        width: rect.width,
        height: rect.height,
        opacity: visible ? 1 : 0,
        overflow: "hidden",
        paddingTop: insetHeader ? top : 0,
        ...(sidebar ? { backgroundColor: color.sidebar } : {}),
      }}
    >
      <ScrollingHeader value={inheritHeader ? scrollingHeader : null}>
        <ScrollHeaderInset value={insetHeader ? 0 : top}>
          <ManualScrollInsets value={manualInsets ?? inheritedManual}>
            <SidebarSurface value={sidebar ?? inheritedSidebar}>{children}</SidebarSurface>
          </ManualScrollInsets>
        </ScrollHeaderInset>
      </ScrollingHeader>
    </View>
  );
}
function ViewportContent({
  children,
  bounds,
  allowDivision,
}: {
  children: ReactNode;
  bounds: { width: number; height: number };
  allowDivision: boolean;
}) {
  // Regions report only once the view is in a window. Waiting for them would leave every tab
  // blank until its first visit; the first report re-renders synchronously, before that frame draws.
  const regions = useReservedRegions();
  if (!bounds.width || !bounds.height) return <Loading />;
  const rect = allowDivision ? { x: 0, y: 0, ...bounds } : usableViewport(bounds, regions);
  const localRegions = regions.map((region) => ({
    ...region,
    frame: {
      ...region.frame,
      x: region.frame.x - rect.x,
      y: region.frame.y - rect.y,
    },
  }));
  return (
    <View style={{ flex: 1 }}>
      <ViewportPane rect={rect} viewportWidth={bounds.width}>
        <ViewportContext
          value={{ bounds: { width: rect.width, height: rect.height }, regions: localRegions }}
        >
          {children}
        </ViewportContext>
      </ViewportPane>
    </View>
  );
}
export function MeasuredViewport({
  children,
  allowDivision = false,
}: {
  children: ReactNode;
  allowDivision?: boolean;
}) {
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  return (
    <ReservedRegionsProvider
      style={{ flex: 1 }}
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout;
        if (width > 0 && height > 0) setBounds({ width, height });
      }}
    >
      <ViewportContent bounds={bounds} allowDivision={allowDivision}>
        {children}
      </ViewportContent>
    </ReservedRegionsProvider>
  );
}
// One native screen boundary owns bar insets; nested content measures its own fold coordinates.
function ContentArea({
  children,
  enabled = true,
  allowDivision,
  scrollInsets,
  inheritedHeaderInset,
}: {
  children: ReactNode;
  enabled?: boolean;
  allowDivision: boolean;
  scrollInsets: boolean;
  inheritedHeaderInset: number | undefined;
}) {
  const consumed = useContext(InsetsConsumed);
  return (
    <SafeAreaProvider style={{ flex: 1 }}>
      <BarInset inherited={inheritedHeaderInset} scrollInsets={scrollInsets}>
        <SafeAreaView
          edges={
            enabled && !consumed
              ? scrollInsets
                ? ["left", "right"]
                : ["left", "right", "top", "bottom"]
              : []
          }
          style={{ flex: 1 }}
        >
          <InsetsConsumed value={consumed || enabled}>
            <MeasuredViewport allowDivision={allowDivision}>{children}</MeasuredViewport>
          </InsetsConsumed>
        </SafeAreaView>
      </BarInset>
    </SafeAreaProvider>
  );
}
// What the bars cover at the top of this screen, as UIKit reports it. The navigator's header height
// is wrong on an open iPhone Duo, where the bar stands at the side and covers no top edge.
function BarInset({
  children,
  inherited,
  scrollInsets,
}: {
  children: ReactNode;
  inherited: number | undefined;
  scrollInsets: boolean;
}) {
  const top = useSafeAreaInsets().top;
  return (
    <ScrollHeaderInset value={inherited ?? (scrollInsets ? top : 0)}>{children}</ScrollHeaderInset>
  );
}

// Extend the native item description once: UIKit owns iOS bars; Android uses the same actions
// through our existing Sheet/Row primitives. Choice is flat and cannot represent bar submenus.
export function nativeHeaderOptions<const T extends NativeStackNavigationOptions>(options: T) {
  if (Platform.OS === "ios") return options;
  const left = options.unstable_headerLeftItems,
    right = options.unstable_headerRightItems;
  return {
    ...options,
    ...(left ? { headerLeft: createHeaderItemsFallback(left({})) } : {}),
    ...(right ? { headerRight: createHeaderItemsFallback(right({})) } : {}),
  };
}
function createHeaderItemsFallback(items: NativeStackHeaderItem[]) {
  return function HeaderItems() {
    return <HeaderItemsFallback items={items} />;
  };
}
function HeaderItemsFallback({ items }: { items: NativeStackHeaderItem[] }) {
  const [open, setOpen] = useState(false);
  const color = usePalette();
  const actions = items.filter((item) => item.type === "button" || item.type === "menu");
  if (!actions.length) return null;
  const first = actions[0],
    title = actions.length === 1 ? (first?.label ?? "") : t("ticket.selection.more");
  function menuRows(entries: NativeStackHeaderItemMenu["menu"]["items"]): ReactNode {
    return entries.map((item, index) =>
      item.type === "submenu" ? (
        <Section key={`${index}:${item.label}`} title={item.label}>
          {menuRows(item.items)}
        </Section>
      ) : item.hidden ? null : (
        <Row
          key={`${index}:${item.label}`}
          title={item.label}
          interaction={item.state === undefined ? "action" : "choice"}
          {...(item.description ? { caption: item.description } : {})}
          disabled={item.disabled ?? false}
          selected={item.state === "on"}
          onPress={() => {
            setOpen(false);
            item.onPress();
          }}
        />
      ),
    );
  }
  return (
    <>
      <SystemButton
        title={title}
        color={color.accent}
        disabled={actions.length === 1 && first?.disabled}
        onPress={() => {
          if (actions.length === 1 && first?.type === "button") first.onPress();
          else setOpen(true);
        }}
      />
      <Sheet title={title} open={open} onClose={() => setOpen(false)}>
        {actions.map((item, index) =>
          item.type === "menu" ? (
            <Section key={`${index}:${item.label}`} title={item.label}>
              {menuRows(item.menu.items)}
            </Section>
          ) : (
            <Row
              key={`${index}:${item.label}`}
              title={item.label}
              interaction="action"
              disabled={item.disabled ?? false}
              onPress={() => {
                setOpen(false);
                item.onPress();
              }}
            />
          ),
        )}
      </Sheet>
    </>
  );
}
const IOSMenu = lazy(() => import("./native-menu.ios.tsx"));
export function Menu({
  title,
  items,
  children,
  fill = false,
}: {
  title: string;
  items: NativeStackHeaderItemMenu["menu"]["items"];
  children: ReactNode;
  fill?: boolean;
}) {
  const [width, setWidth] = useState(0);
  const handlers = new Map<string, () => void>();
  function actions(entries: NativeStackHeaderItemMenu["menu"]["items"], prefix = ""): MenuAction[] {
    return entries.map((item, index) => {
      const id = `${prefix}${index}`;
      if (item.type === "submenu")
        return {
          id,
          title: item.label,
          ...(item.inline === undefined ? {} : { displayInline: item.inline }),
          subactions: actions(item.items, `${id}.`),
        };
      handlers.set(id, item.onPress);
      return {
        id,
        title: item.label,
        ...(item.state === "on" || item.state === "off" ? { state: item.state } : {}),
        attributes: {
          ...(item.disabled === undefined ? {} : { disabled: item.disabled }),
          ...(item.hidden === undefined ? {} : { hidden: item.hidden }),
          ...(item.destructive === undefined ? {} : { destructive: item.destructive }),
        },
      };
    });
  }
  const content = fill ? <View style={{ width }}>{children}</View> : children;
  const menu =
    Platform.OS === "ios" ? (
      <Suspense fallback={content}>
        <IOSMenu title={title} items={items}>
          {content}
        </IOSMenu>
      </Suspense>
    ) : (
      <MenuView
        title={title}
        actions={actions(items)}
        onPressAction={({ nativeEvent }) => handlers.get(nativeEvent.event)?.()}
      >
        {content}
      </MenuView>
    );
  // SwiftUI measures menu labels intrinsically; form rows take their measured RN container width.
  return fill ? (
    <View
      style={{ alignSelf: "stretch", minHeight: 44 }}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      {width > 0 && menu}
    </View>
  ) : (
    menu
  );
}

export function Brand() {
  const color = usePalette();
  return (
    <View
      style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 18 }}
      accessibilityLabel="Kanvil"
      accessible
    >
      <Svg width={58} height={34} viewBox={brandMark.viewBox}>
        <Path d={brandMark.path} fill={color.accent} />
      </Svg>
      <Text
        style={{ fontSize: 29, fontWeight: "700", letterSpacing: -0.7, color: color.foreground }}
      >
        Kanvil
      </Text>
    </View>
  );
}
// Actions offered together in a sheet read as a menu: full-width rows, label at the start.
const ActionList = createContext(false);
export function Actions({ children }: { children: ReactNode }) {
  return (
    <ActionList value>
      <View>{children}</View>
    </ActionList>
  );
}
// One button for every action. Filled accent for the screen's main action, a neutral fill for
// the rest, text alone for inline actions; colour is kept for the main action and for danger.
export function Button({
  title,
  onPress,
  disabled = false,
  primary = false,
  selected = false,
  danger = false,
  accessibilityLabel,
  compact = false,
  plain = false,
  disclosure = false,
  leading,
  trailing,
  children,
  dismissKeyboard = true,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
  selected?: boolean;
  danger?: boolean;
  accessibilityLabel?: string;
  compact?: boolean;
  plain?: boolean;
  disclosure?: boolean;
  leading?: ReactNode;
  trailing?: ReactNode;
  children?: ReactNode;
  dismissKeyboard?: boolean;
}) {
  const color = usePalette();
  const formAction = useContext(FormAction),
    listed = useContext(ActionList) && !primary && !compact;
  useEffect(() => {
    if (!primary || !formAction) return undefined;
    formAction({ title, onPress, disabled });
    return () => formAction(undefined);
  }, [primary, formAction, title, onPress, disabled]);
  if (primary && formAction) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityState={{ disabled, ...(selected ? { selected: true } : {}) }}
      onPress={() => {
        if (dismissKeyboard) Keyboard.dismiss();
        onPress();
      }}
      disabled={disabled}
      hitSlop={compact ? 5 : undefined}
      style={({ pressed }) => [
        styles.button,
        primary
          ? { alignSelf: "stretch", minHeight: 50, borderRadius: 14, backgroundColor: color.accent }
          : plain
            ? { alignSelf: "flex-start", paddingHorizontal: 0 }
            : selected
              ? { alignSelf: "flex-start", backgroundColor: color.accent }
              : { alignSelf: "flex-start", backgroundColor: color.background },
        compact && {
          minHeight: 34,
          minWidth: 34,
          paddingHorizontal: plain ? 8 : 10,
          paddingVertical: 6,
          borderRadius: 8,
        },
        listed && {
          alignSelf: "stretch",
          alignItems: "flex-start",
          minHeight: 48,
          paddingHorizontal: 0,
          borderRadius: 0,
          backgroundColor: "transparent",
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: color.line,
        },
        { opacity: disabled ? 0.4 : pressed ? 0.6 : 1 },
        !!(disclosure || leading || trailing) && { flexDirection: "row", gap: 6 },
        disclosure && { alignSelf: "stretch", justifyContent: "space-between" },
      ]}
    >
      {leading}
      {children ??
        (title ? (
          <Text
            style={{
              color: danger
                ? color.danger
                : primary || (selected && !plain)
                  ? color.accentForeground
                  : plain
                    ? color.accent
                    : color.foreground,
              fontWeight: primary || selected ? "600" : listed ? "400" : "500",
              fontSize: primary || listed ? 17 : compact ? 14 : 15,
              flexShrink: 1,
            }}
          >
            {title}
          </Text>
        ) : null)}
      {trailing}
      {disclosure && <DecorativeIcon name="chevron-expand" size={15} color={color.muted} />}
    </Pressable>
  );
}
export function Field({
  label,
  variant = "standard",
  labelHidden = variant === "search",
  ...input
}: ComponentProps<typeof TextInput> & {
  label: string;
  variant?: "standard" | "title" | "search";
  labelHidden?: boolean;
}) {
  // A search box names itself in its placeholder and never corrects what is typed.
  const props: typeof input =
    variant === "search"
      ? {
          placeholder: label,
          autoCorrect: false,
          autoCapitalize: "none",
          clearButtonMode: "while-editing",
          returnKeyType: "search",
          ...input,
        }
      : input;
  const color = usePalette(),
    [focused, setFocused] = useState(false);
  const colorScheme = useColorScheme();
  const readOnly = !props.secureTextEntry && (props.editable === false || props.readOnly === true);
  const staticValue =
    props.value || props.defaultValue || props.placeholder || t("ticket.field.noValue");
  return (
    <View
      style={
        readOnly && !props.multiline && !labelHidden
          ? {
              flexDirection: "row",
              alignItems: "center",
              minHeight: 44,
              gap: 12,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: color.line,
            }
          : styles.field
      }
    >
      {!labelHidden && (
        <Text
          style={[
            styles.label,
            { color: color.muted },
            readOnly &&
              !props.multiline && {
                maxWidth: "50%",
                flexShrink: 1,
                fontSize: 16,
                lineHeight: 22,
                fontWeight: "400",
                color: color.foreground,
              },
          ]}
        >
          {label}
        </Text>
      )}
      {readOnly ? (
        <View style={!props.multiline && !labelHidden ? { flex: 1, minWidth: 0 } : undefined}>
          <Text
            selectable
            accessibilityLabel={t("native.labelValue", { label, value: staticValue })}
            style={[
              { color: color.muted, fontSize: 16, lineHeight: 24, paddingVertical: 10 },
              !props.multiline &&
                !labelHidden && { textAlign: I18nManager.isRTL ? "left" : "right" },
              props.style,
            ]}
          >
            {staticValue}
          </Text>
        </View>
      ) : (
        <TextInput
          autoCapitalize={props.secureTextEntry ? "none" : "sentences"}
          autoCorrect={!props.secureTextEntry}
          {...props}
          accessibilityLabel={label}
          onFocus={(event) => {
            setFocused(true);
            props.onFocus?.(event);
          }}
          onBlur={(event) => {
            setFocused(false);
            props.onBlur?.(event);
          }}
          placeholderTextColor={color.muted}
          keyboardAppearance={colorScheme === "dark" ? "dark" : "light"}
          style={[
            styles.input,
            {
              color: color.foreground,
              borderColor: focused ? color.accent : "transparent",
              backgroundColor: color.background,
            },
            props.multiline && {
              minHeight: variant === "title" ? 42 : 96,
              paddingTop: 12,
              textAlignVertical: "top",
            },
            variant === "title" && {
              paddingHorizontal: 0,
              paddingVertical: 8,
              borderWidth: 0,
              backgroundColor: "transparent",
              fontSize: 24,
              lineHeight: 30,
              fontWeight: "700",
              letterSpacing: -0.4,
            },
            props.style,
          ]}
        />
      )}
    </View>
  );
}
export function MarkdownField({
  label,
  value,
  onChangeText,
  maxLength,
  status,
  autoFocus = false,
  labelHidden = false,
}: {
  label: string;
  value: string;
  onChangeText: (text: string) => void;
  maxLength?: number;
  status?: ReactNode;
  autoFocus?: boolean;
  labelHidden?: boolean;
}) {
  const input = useRef<ComponentRef<typeof TextInput>>(null),
    color = usePalette();
  const [selection, setSelection] = useState({ start: 0, end: 0 }),
    [preview, setPreview] = useState(false);
  const accessoryId = useId();
  function apply(format: MarkdownFormat) {
    const edit = formatMarkdown(value, selection.start, selection.end, format);
    onChangeText(value.slice(0, edit.from) + edit.text + value.slice(edit.to));
    setSelection({ start: edit.start, end: edit.end });
    input.current?.focus();
  }
  const toolbar = (
    <ScrollView
      horizontal
      keyboardShouldPersistTaps="always"
      showsHorizontalScrollIndicator={false}
      style={{ backgroundColor: color.background, borderRadius: 10 }}
      contentContainerStyle={{ gap: 0, paddingHorizontal: 2 }}
    >
      {markdownFormats.map((format) => (
        <Button
          compact
          plain
          dismissKeyboard={false}
          key={format}
          title=""
          accessibilityLabel={formats[format].label}
          leading={<TicketGlyph name={markdownIcons[format]} color={color.muted} />}
          disabled={format === "link" && selection.start === selection.end}
          onPress={() => apply(format)}
        />
      ))}
    </ScrollView>
  );
  return (
    <View style={{ gap: 6 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <View style={{ flex: 1, gap: 2 }}>
          {!labelHidden && <Text style={[styles.label, { color: color.muted }]}>{label}</Text>}
          {status}
        </View>
        <SegmentedControl
          values={[t("detail.markdown.write"), t("detail.markdown.preview")]}
          selectedIndex={preview ? 1 : 0}
          onChange={({ nativeEvent }) => setPreview(nativeEvent.selectedSegmentIndex === 1)}
          accessibilityLabel={label}
          style={{ minWidth: 168, height: 32 }}
        />
      </View>
      {!preview &&
        (Platform.OS === "ios" ? (
          <InputAccessoryView nativeID={accessoryId} backgroundColor={color.background}>
            {toolbar}
          </InputAccessoryView>
        ) : (
          toolbar
        ))}
      {preview ? (
        <Markdown>{value}</Markdown>
      ) : (
        <Field
          ref={input}
          inputAccessoryViewID={Platform.OS === "ios" ? accessoryId : undefined}
          label={label}
          labelHidden
          autoFocus={autoFocus}
          style={{ minHeight: 144 }}
          value={value}
          onChangeText={onChangeText}
          multiline
          selection={selection}
          onSelectionChange={(event) => setSelection(event.nativeEvent.selection)}
          {...(maxLength ? { maxLength } : {})}
        />
      )}
    </View>
  );
}
export function TicketPicker({
  projectId,
  label,
  value,
  onChange,
  excludeId,
}: {
  projectId: string;
  label: string;
  value: string | null;
  onChange: (id: string | null) => void;
  excludeId?: string;
}) {
  const { api } = useConnection(),
    [open, setOpen] = useState(false),
    [query, setQuery] = useState("");
  const [delay] = useState(createSearchDelay);
  const ticket = useQuery(api.ticketReference(projectId, value));
  const request = api.ticketRows("list_tickets", { projectId, q: query, limit: 50 }, delay);
  const matches = useQuery({
    ...request,
    placeholderData: previousSearch(request.queryKey[3]),
    enabled: open,
  });
  return (
    <View style={styles.field}>
      <Text style={[styles.label, { color: usePalette().muted }]}>{label}</Text>
      <Button
        disclosure
        title={
          ticket.data ? `${ticket.data.key} · ${ticket.data.title}` : t("ticket.picker.noParent")
        }
        onPress={() => {
          setQuery("");
          setOpen(true);
        }}
      />
      <Sheet title={label} open={open} onClose={() => setOpen(false)}>
        <Field
          label={t("ticket.picker.searchLabel", { label })}
          value={query}
          onChangeText={delay.onChange(setQuery)}
          onSubmitEditing={delay.flush}
          placeholder={t("ticket.picker.searchPlaceholder")}
          autoFocus
        />
        <Button
          title={t("ticket.picker.noParent")}
          onPress={() => {
            onChange(null);
            setOpen(false);
          }}
        />
        <ErrorNotice error={matches.error} />
        {(matches.isPending || matches.isPlaceholderData) && <Loading />}
        {matches.data?.items
          .filter((item) => item.id !== excludeId)
          .map((item) => (
            <TicketRow
              key={item.id}
              ticket={item}
              onPress={() => {
                if (matches.isPlaceholderData) return;
                onChange(item.id);
                setOpen(false);
              }}
            />
          ))}
      </Sheet>
    </View>
  );
}
function SheetCloseButton() {
  const navigation = useNavigation(),
    color = usePalette();
  return (
    <HeaderButton
      action={{ title: t("common.action.close"), onPress: () => navigation.goBack() }}
      color={color.accent}
    />
  );
}
export function Sheet({
  title,
  open,
  onClose,
  onDismissed,
  children,
  scroll = true,
}: {
  title: string;
  open: boolean;
  onClose: () => void;
  onDismissed?: () => void;
  children: ReactNode;
  scroll?: boolean;
}) {
  const color = usePalette(),
    parentAfterSheet = useContext(AfterSheet);
  const pending = useRef<(() => void) | undefined>(undefined);
  const [submit, setSubmit] = useState<ButtonAction>();
  const navigation = useNavigationContainerRef<SheetRoutes>();
  const [presented, setPresented] = useState(false);
  const close = useCallback(() => navigation.goBack(), [navigation]);
  const afterSheet = useCallback(
    (action: () => void) => {
      pending.current = action;
      close();
    },
    [close],
  );
  const dark = useColorScheme() === "dark";
  const leaving = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(leaving.current), []);
  useEffect(() => {
    if (!open && presented && navigation.isReady() && navigation.canGoBack()) navigation.goBack();
  }, [open, presented, navigation]);
  if (!open && !presented) return null;
  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
      <NavigationIndependentTree>
        <NavigationContainer
          ref={navigation}
          onReady={() => setPresented(true)}
          theme={dark ? DarkTheme : DefaultTheme}
          initialState={{ index: 1, routes: [{ name: "Hidden" }, { name: "Sheet" }] }}
          onStateChange={(state) => {
            if (state?.routes[state.index]?.name !== "Hidden") return;
            onClose();
            // ponytail: a sheet sends no event once it has left the screen, so the temporary
            // navigator outlives the dismissal by a fixed half second. Use the screen's
            // disappear event if react-native-screens starts reporting one for sheets.
            leaving.current = setTimeout(() => {
              setPresented(false);
              const action = pending.current;
              pending.current = undefined;
              onDismissed?.();
              if (action) {
                if (parentAfterSheet) parentAfterSheet(action);
                else action();
              }
            }, 500);
          }}
        >
          <SheetStack.Navigator
            screenOptions={{
              headerShadowVisible: false,
              contentStyle: { backgroundColor: color.surface },
              headerStyle: { backgroundColor: color.surface },
              headerTintColor: color.accent,
              headerTitleStyle: { color: color.foreground },
            }}
          >
            <SheetStack.Screen
              name="Hidden"
              options={{ headerShown: false, contentStyle: { backgroundColor: "transparent" } }}
            >
              {() => null}
            </SheetStack.Screen>
            <SheetStack.Screen
              name="Sheet"
              options={{
                presentation: "formSheet",
                sheetAllowedDetents: [0.62, 1],
                sheetGrabberVisible: true,
                sheetCornerRadius: 24,
                title,
                headerLeft: SheetCloseButton,
                headerRight: createHeaderFallback(submit, color.accent),
                unstable_headerLeftItems: () => [
                  createHeaderAction(t("common.action.close"), close, {
                    type: "sfSymbol",
                    name: "xmark",
                  }),
                ],
                unstable_headerRightItems: () =>
                  submit
                    ? [
                        {
                          ...createHeaderAction(
                            submit.title,
                            submit.onPress,
                            { type: "sfSymbol", name: "checkmark" },
                            submit.disabled,
                            { identifier: "sheet-submit" },
                          ),
                          variant: "done",
                        },
                      ]
                    : [],
              }}
            >
              {() => (
                <ManualScrollInsets value={false}>
                  <SidebarSurface value={false}>
                    <InsetsConsumed value={false}>
                      <SafeAreaProvider style={{ backgroundColor: color.surface }}>
                        <FormAction value={setSubmit}>
                          <AfterSheet value={afterSheet}>
                            <ScreenTitle value={null}>
                              <Screen scroll={scroll}>{children}</Screen>
                            </ScreenTitle>
                          </AfterSheet>
                        </FormAction>
                      </SafeAreaProvider>
                    </InsetsConsumed>
                  </SidebarSurface>
                </ManualScrollInsets>
              )}
            </SheetStack.Screen>
          </SheetStack.Navigator>
        </NavigationContainer>
      </NavigationIndependentTree>
    </View>
  );
}
export function Choice({
  label,
  value,
  options,
  onChange,
  selected,
  onToggle,
  emptyLabel = t("ticket.field.noValue"),
  disabled = false,
  compact = false,
  summary,
  inline = false,
  disclosure = false,
}: {
  label: string;
  value: string;
  options: { value: string; label: string; leading?: ReactNode; symbol?: string }[];
  onChange: (value: string) => void;
  selected?: string[];
  onToggle?: (value: string) => void;
  emptyLabel?: string;
  disabled?: boolean;
  compact?: boolean;
  summary?: ReactNode;
  inline?: boolean;
  disclosure?: boolean;
}) {
  const color = usePalette(),
    [open, setOpen] = useState(false),
    [query, setQuery] = useState("");
  const current = selected
    ? options
        .filter((option) => selected.includes(option.value))
        .map((option) => option.label)
        .join(", ") || emptyLabel
    : (options.find((option) => option.value === value)?.label ?? (value || emptyLabel));
  const anchored = !selected && options.length > 0 && options.length <= 7;
  const choices = (
    <>
      {options.length > 7 && (
        <Field
          label={t("ticket.property.search", { label })}
          value={query}
          onChangeText={setQuery}
          autoFocus
          variant="search"
          labelHidden
          placeholder={t("ticket.property.search", { label })}
          autoCorrect={false}
        />
      )}
      {options
        .filter((option) => option.label.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
        .map((option) =>
          selected ? (
            <Check
              key={option.value}
              label={option.label}
              checked={selected.includes(option.value)}
              variant="checkbox"
              leading={option.leading}
              onChange={() => onToggle?.(option.value)}
            />
          ) : (
            <Row
              key={option.value}
              title={option.label}
              leading={option.leading}
              accessibilityLabel={t("native.labelValue", { label, value: option.label })}
              interaction="choice"
              selected={option.value === value}
              trailing={option.value === value ? undefined : <View />}
              onPress={() => {
                onChange(option.value);
                setOpen(false);
              }}
            />
          ),
        )}
    </>
  );
  const trigger = compact ? (
    <Button
      compact
      disclosure={disclosure}
      title={selected?.length === 0 && emptyLabel === t("ticket.field.noValue") ? label : current}
      disabled={disabled}
      leading={summary ? undefined : options.find((option) => option.value === value)?.leading}
      accessibilityLabel={t("native.labelValue", { label, value: current })}
      onPress={() => {
        if (!anchored) {
          setQuery("");
          setOpen(true);
        }
      }}
    >
      {summary}
    </Button>
  ) : (
    <Row
      compact
      title={label}
      disabled={disabled}
      accessibilityLabel={t("native.labelValue", { label, value: current })}
      onPress={() => {
        if (!anchored) {
          setQuery("");
          setOpen(true);
        }
      }}
      trailing={
        <View style={{ flexDirection: "row", gap: 8, alignItems: "center", maxWidth: "56%" }}>
          {options.find((option) => option.value === value)?.leading}
          {summary ?? (
            <Text style={{ color: color.muted, fontSize: 15, flexShrink: 1 }}>
              {selected && selected.length > 1
                ? t("ticket.selection.selected", { count: selected.length })
                : current}
            </Text>
          )}
          <DecorativeIcon name="chevron-expand" color={color.muted} size={14} accessible={false} />
        </View>
      }
    />
  );
  const items: NativeStackHeaderItemMenu["menu"]["items"] = options.map((option) => {
    const symbol = option.symbol ? nativeMenuSymbol(option.symbol) : undefined;
    return {
      type: "action",
      label: option.label,
      state: option.value === value ? "on" : "off",
      ...(symbol ? { icon: { type: "sfSymbol", name: symbol } } : {}),
      onPress: () => {
        if (!disabled) onChange(option.value);
      },
    };
  });
  return (
    <View style={[styles.field, compact && { maxWidth: "100%", alignSelf: "flex-start" }]}>
      {anchored && !disabled ? (
        <Menu title={label} items={items} fill={!compact}>
          {trigger}
        </Menu>
      ) : (
        trigger
      )}
      {!anchored &&
        (inline ? (
          open && <View>{choices}</View>
        ) : (
          <Sheet title={label} open={open} onClose={() => setOpen(false)}>
            {choices}
          </Sheet>
        ))}
    </View>
  );
}
// Icon, workflow and label editors share color names, actual swatches and custom color entry.
export function ColorChoice({
  label,
  value,
  onChange,
  presetsOnly = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  presetsOnly?: boolean;
}) {
  const custom = !isPresetColor(value);
  return (
    <>
      <Choice
        label={label}
        value={custom ? "custom" : value}
        onChange={(next) => onChange(next === "custom" ? "#" : next)}
        options={[
          ...projectIconColors.map((tone) => ({
            value: tone,
            label: t(`settings.color.${tone}`),
            leading: <TicketTag tag={tone} color={tone} indicatorOnly />,
          })),
          ...(presetsOnly ? [] : [{ value: "custom", label: t("settings.color.custom") }]),
        ]}
      />
      {custom && !presetsOnly && (
        <Field
          label={t("settings.color.custom")}
          value={value}
          onChangeText={onChange}
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={7}
          placeholder="#3458c5"
        />
      )}
    </>
  );
}
export function Check({
  label,
  accessibilityLabel = label,
  checked,
  onChange,
  disabled = false,
  leading,
  variant = "switch",
}: {
  label: string;
  accessibilityLabel?: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  leading?: ReactNode;
  variant?: "switch" | "checkbox";
}) {
  const color = usePalette();
  if (variant === "switch")
    return (
      <Pressable
        accessible={false}
        disabled={disabled}
        onPress={() => onChange(!checked)}
        style={({ pressed }) => ({
          minHeight: 52,
          paddingVertical: Platform.OS === "ios" ? 10 : 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: color.line,
          opacity: pressed ? 0.6 : 1,
        })}
      >
        {leading}
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text
            accessible={false}
            style={{
              color: disabled ? color.muted : color.foreground,
              fontSize: 16,
              lineHeight: 22,
            }}
          >
            {label}
          </Text>
        </View>
        <Switch
          accessibilityLabel={accessibilityLabel}
          style={{ alignSelf: "center", flexShrink: 0 }}
          disabled={disabled}
          value={checked}
          onValueChange={onChange}
          trackColor={{ true: color.accent }}
        />
      </Pressable>
    );
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={() => onChange(!checked)}
      style={styles.check}
    >
      <DecorativeIcon
        name={checked ? "checkbox" : "square-outline"}
        size={24}
        color={checked ? color.accent : color.muted}
      />
      {leading}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ color: color.foreground, fontSize: 16, lineHeight: 22 }}>{label}</Text>
      </View>
    </Pressable>
  );
}
// Date and custom-field editors extend the same Choice/Field/Check controls used by forms.
export function NativeDatePicker(
  props: Pick<
    ComponentProps<typeof DateTimePicker>,
    "value" | "minimumDate" | "maximumDate" | "timeZoneName" | "onChange"
  >,
) {
  return (
    <DateTimePicker
      {...props}
      mode="date"
      display={Platform.OS === "ios" ? "inline" : "default"}
      locale={activeLocale()}
      accentColor={usePalette().accent}
      style={Platform.OS === "ios" ? { height: 360, alignSelf: "stretch" } : undefined}
    />
  );
}
export function DateField({
  label,
  value,
  onChange,
  dayBoundary,
  bounds,
  clearable = true,
}: {
  label: string;
  value: string | null;
  onChange: (value: string | null) => void;
  dayBoundary?: "start" | "end";
  bounds?: { from?: string | null; to?: string | null };
  clearable?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [today] = useState(() => new Date());
  const color = usePalette();
  return (
    <View style={styles.field}>
      <Text style={[styles.label, { color: color.muted }]}>{label}</Text>
      <Button
        disclosure
        title={
          value
            ? formatDate(value, {
                dateStyle: "medium",
                ...(!dayBoundary ? { timeZone: "UTC" } : {}),
              })
            : t("ticket.date.placeholder")
        }
        accessibilityLabel={label}
        onPress={() => setOpen(true)}
      />
      <Sheet title={label} open={open} onClose={() => setOpen(false)}>
        <NativeDatePicker
          {...(!dayBoundary ? { timeZoneName: "UTC" } : {})}
          value={value ? new Date(dayBoundary ? value : `${value}T12:00:00Z`) : today}
          {...(bounds?.from ? { minimumDate: new Date(bounds.from) } : {})}
          {...(bounds?.to ? { maximumDate: new Date(bounds.to) } : {})}
          onChange={(event, date) => {
            if (event.type === "set" && date) {
              if (dayBoundary) {
                date.setHours(
                  dayBoundary === "end" ? 23 : 0,
                  dayBoundary === "end" ? 59 : 0,
                  dayBoundary === "end" ? 59 : 0,
                  dayBoundary === "end" ? 999 : 0,
                );
                onChange(date.toISOString());
              } else onChange(date.toISOString().slice(0, 10));
            }
            if (Platform.OS === "android") setOpen(false);
          }}
        />
        {clearable && (
          <Button
            title={t("ticket.date.clear", { label })}
            onPress={() => {
              onChange(null);
              setOpen(false);
            }}
          />
        )}
      </Sheet>
    </View>
  );
}
export function CustomFieldInput({
  field,
  value,
  onChange,
}: {
  field: Pick<CustomField, "name" | "type" | "options">;
  value: CustomFieldValue | null | undefined;
  onChange: (value: CustomFieldValue | null) => void;
}) {
  if (field.type === "checkbox")
    return <Check label={field.name} checked={value === true} onChange={onChange} />;
  if (field.type === "date")
    return (
      <DateField
        label={field.name}
        value={typeof value === "string" ? value : null}
        onChange={onChange}
      />
    );
  if (field.type === "select" || field.type === "multiselect")
    return (
      <Choice
        label={field.name}
        value={typeof value === "string" ? value : ""}
        options={[
          { value: "", label: t("ticket.field.noValue") },
          ...field.options.map((option) => ({ value: option.id, label: option.name })),
        ]}
        {...(field.type === "multiselect"
          ? {
              selected: Array.isArray(value) ? value : [],
              onToggle: (option: string) => {
                const previous = Array.isArray(value) ? value : [];
                onChange(
                  option
                    ? previous.includes(option)
                      ? previous.filter((item) => item !== option)
                      : [...previous, option]
                    : [],
                );
              },
            }
          : {})}
        onChange={(next) => onChange(next || null)}
      />
    );
  return (
    <Field
      label={field.name}
      value={typeof value === "string" || typeof value === "number" ? String(value) : ""}
      keyboardType={field.type === "number" ? "decimal-pad" : "default"}
      onChangeText={(next) => onChange(next === "" ? null : next)}
    />
  );
}
export function ErrorNotice({
  error,
  onRetry,
  retrying = false,
  background = false,
}: {
  error: unknown;
  onRetry?: () => void;
  retrying?: boolean;
  background?: boolean;
}) {
  const color = usePalette(),
    live = useContext(LiveStatus),
    navigation = useContext(NavigationContext),
    insideScreen = useContext(InsetsConsumed);
  if (!error) return null;
  if (background && live === "offline" && !(error instanceof ApiError && error.status < 500))
    return null;
  const message = (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, marginVertical: 12 }}>
      <View style={{ paddingTop: 1 }}>
        <DecorativeIcon
          name="alert-circle-outline"
          size={18}
          color={background ? color.muted : color.danger}
          accessible={false}
        />
      </View>
      <Text
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        style={{
          color: background ? color.muted : color.danger,
          flexShrink: 1,
          fontSize: 14,
          lineHeight: 20,
        }}
      >
        {errorMessage(error)}
      </Text>
    </View>
  );
  const notice = onRetry ? (
    <View>
      {message}
      <Button plain title={t("common.action.retry")} disabled={retrying} onPress={onRetry} />
      {retrying && <Loading />}
    </View>
  ) : (
    message
  );
  return navigation && !insideScreen ? <Screen>{notice}</Screen> : notice;
}
export function Loading() {
  const color = usePalette(),
    navigation = useContext(NavigationContext),
    insideScreen = useContext(InsetsConsumed);
  const indicator = (
    <ActivityIndicator
      accessibilityLabel={t("native.ui.loading")}
      color={color.accent}
      style={{ margin: 24 }}
    />
  );
  // Initial reads use the same screen boundary as their loaded content.
  return navigation && !insideScreen ? <Screen>{indicator}</Screen> : indicator;
}
// Collections share one empty presentation; forms and reading screens retain their own content.
export function EmptyState({
  title,
  icon = "ticket",
  children,
}: {
  title: string;
  icon?: string;
  children?: ReactNode;
}) {
  const color = usePalette();
  return (
    <View
      style={{
        paddingHorizontal: 24,
        paddingVertical: 56,
        gap: 12,
        alignItems: "center",
        maxWidth: 420,
        width: "100%",
        alignSelf: "center",
      }}
    >
      <TicketGlyph name={icon} size={34} color={color.muted} weight={1.5} />
      <Text
        accessibilityRole="header"
        style={{
          color: color.foreground,
          fontSize: 17,
          lineHeight: 22,
          fontWeight: "600",
          textAlign: "center",
        }}
      >
        {title}
      </Text>
      {children}
    </View>
  );
}
// A muted line led by the agent that acted, or the line alone when a person did.
export function AgentCaption({ agent, children }: { agent: string | null; children: string }) {
  const color = usePalette();
  if (!agent) return <Body muted>{children}</Body>;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <AgentSymbol agent={agent} color={color.muted} size={14} />
      <View style={{ flexShrink: 1 }}>
        <Body muted>{[agentName(agent), children].join(" · ")}</Body>
      </View>
    </View>
  );
}

export function Body({
  children,
  muted = false,
  small = false,
  strong = false,
  accessibilityLabel,
}: {
  children: ReactNode;
  muted?: boolean;
  small?: boolean;
  strong?: boolean;
  accessibilityLabel?: string;
}) {
  const color = usePalette();
  return (
    <Text
      accessibilityLabel={accessibilityLabel}
      style={{
        color: muted ? color.muted : color.foreground,
        lineHeight: small ? 18 : 24,
        fontSize: small ? 13 : 16,
        ...(strong ? { fontWeight: "600" } : {}),
      }}
    >
      {children}
    </Text>
  );
}
export function Heading({
  children,
  compact = false,
  disclosure,
  leading,
  count,
  sticky = false,
  tint,
  align = "auto",
}: {
  children: ReactNode;
  compact?: boolean;
  leading?: ReactNode;
  count?: number;
  sticky?: boolean;
  // A color the section belongs to, such as its status: the heading becomes a band in it.
  tint?: string | undefined;
  align?: "auto" | "center";
  disclosure?: {
    expanded: boolean;
    count?: number;
    countLabel?: string;
    leading?: ReactNode;
    label: string;
    onPress: () => void;
  };
}) {
  const color = usePalette(),
    padded = useContext(PaddedContent),
    sidebar = useContext(SidebarSurface);
  const title = (
    <Text
      accessibilityRole="header"
      style={[
        styles.heading,
        { color: compact && !disclosure ? color.muted : color.foreground, textAlign: align },
        compact && { fontSize: 13, lineHeight: 20, letterSpacing: 0, fontWeight: "600" },
      ]}
    >
      {children}
    </Text>
  );
  return disclosure ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={disclosure.label}
      accessibilityState={{ expanded: disclosure.expanded }}
      {...(disclosure.count === undefined
        ? {}
        : {
            accessibilityValue: {
              text: disclosure.countLabel ?? t("ticket.list.count", { count: disclosure.count }),
            },
          })}
      onPress={disclosure.onPress}
      style={({ pressed }) => ({
        minHeight: 44,
        paddingHorizontal: padded ? 0 : 16,
        paddingVertical: 10,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        backgroundColor: pressed
          ? color.selection
          : tint
            ? tintedSurface(sidebar ? color.sidebar : color.surface, color.foreground, tint, 0.1)
            : sticky
              ? sidebar
                ? color.sidebar
                : color.surface
              : "transparent",
      })}
    >
      {disclosure.leading}
      <View style={{ flexShrink: 1, minWidth: 0 }}>{title}</View>
      {disclosure.count !== undefined && (
        <Text style={{ color: color.muted, fontSize: 13, fontVariant: ["tabular-nums"] }}>
          {formatNumber(disclosure.count)}
        </Text>
      )}
      <View style={{ flex: 1 }} />
      <DecorativeIcon
        name={
          disclosure.expanded
            ? "chevron-down"
            : I18nManager.isRTL
              ? "chevron-back"
              : "chevron-forward"
        }
        size={14}
        color={color.muted}
        accessible={false}
      />
    </Pressable>
  ) : leading || count !== undefined ? (
    <View
      accessible
      accessibilityRole="header"
      style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8 }}
    >
      {leading}
      <View style={{ flex: 1 }}>{title}</View>
      {count !== undefined && (
        <Text style={{ color: color.muted, fontSize: 12 }}>{formatNumber(count)}</Text>
      )}
    </View>
  ) : (
    title
  );
}
// A section of one status: the shared heading as a band in that status's color.
export function StatusHeading({
  projectId,
  status,
  stateId,
  disclosure,
  children,
}: {
  projectId: string;
  status: Ticket["status"];
  stateId: string;
  disclosure: Omit<NonNullable<ComponentProps<typeof Heading>["disclosure"]>, "leading">;
  children: ReactNode;
}) {
  return (
    <Heading
      compact
      sticky
      tint={useStatusTone(projectId, status, stateId)}
      disclosure={{
        ...disclosure,
        leading: (
          <PropertyValue
            projectId={projectId}
            property="status"
            value={status}
            stateId={stateId}
            iconOnly
          />
        ),
      }}
    >
      {children}
    </Heading>
  );
}
// A screen names itself in its content, where the name scrolls away with the list.
export function TitleRow({ title, inset = false }: { title: string; inset?: boolean }) {
  const color = usePalette();
  return (
    <Text
      accessibilityRole="header"
      style={{
        color: color.foreground,
        fontSize: 32,
        lineHeight: 38,
        fontWeight: "700",
        letterSpacing: -0.4,
        paddingHorizontal: inset ? 16 : 0,
        // Clears the bar's soft scroll edge, which blurs whatever sits directly under it.
        paddingTop: 12,
        paddingBottom: 6,
      }}
    >
      {title}
    </Text>
  );
}
export function Section({
  title,
  children,
  collapsible = false,
  initiallyOpen = false,
  summary,
  count,
  countLabel,
  action,
}: {
  title?: string;
  children: ReactNode;
  count?: number | undefined;
  countLabel?: string;
  action?: ReactNode;
  collapsible?: boolean;
  initiallyOpen?: boolean;
  summary?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(initiallyOpen);
  return (
    <View style={{ paddingTop: 12, gap: 4 }}>
      {title && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Heading
              compact
              {...(!collapsible && count !== undefined ? { count } : {})}
              {...(collapsible
                ? {
                    disclosure: {
                      expanded,
                      ...(count === undefined
                        ? {}
                        : { count, countLabel: countLabel ?? formatNumber(count) }),
                      label: t(expanded ? "shell.ui.hideValue" : "shell.ui.showValue", {
                        label: title,
                      }),
                      onPress: () => setExpanded((value) => !value),
                    },
                  }
                : {})}
            >
              {title}
            </Heading>
          </View>
          {action}
        </View>
      )}
      {(!title || !collapsible || expanded || !!summary) && (
        <View style={{ gap: 8 }}>{!collapsible || expanded ? children : summary}</View>
      )}
    </View>
  );
}
export function Screen({
  children,
  scroll = true,
  style,
  form = false,
  background,
  safeArea = true,
  allowDivision = false,
  scrollRef,
  header,
  scrollInsets = scroll,
  connectionStatus = true,
}: {
  children: ReactNode;
  scroll?: boolean;
  style?: StyleProp<ViewStyle>;
  form?: boolean;
  background?: string | null;
  safeArea?: boolean;
  allowDivision?: boolean;
  scrollRef?: ComponentProps<typeof ScrollView>["ref"];
  header?: ReactNode;
  scrollInsets?: boolean;
  connectionStatus?: boolean;
}) {
  const color = usePalette(),
    live = useContext(LiveStatus),
    boundary = !useContext(InsetsConsumed),
    sidebarSurface = useContext(SidebarSurface);
  const navigation = useContext(NavigationContext),
    inheritedScrollInset = useContext(ScrollHeaderInset),
    inheritedHeader = useContext(ScrollingHeader),
    inheritedEdges = useContext(ScrollEdgeAttachment),
    title = useContext(ScreenTitle);
  const ios = Platform.OS === "ios",
    modern = ios && Number.parseInt(String(Platform.Version), 10) >= 26;
  const nativeScroll = !!navigation && ios && (allowDivision || (scrollInsets && !background));
  const transparentHeader = !!navigation && ios && (modern || nativeScroll);
  const edgeFrame = useRef<number | undefined>(undefined);
  const attachEdges = useCallback(() => {
    if (!navigation || !nativeScroll || !modern) return;
    if (edgeFrame.current !== undefined) cancelAnimationFrame(edgeFrame.current);
    navigation.setOptions({ scrollEdgeEffects: { top: "automatic", bottom: "automatic" } });
    edgeFrame.current = requestAnimationFrame(() => {
      navigation.setOptions({ scrollEdgeEffects: { top: "soft", bottom: "soft" } });
    });
  }, [navigation, nativeScroll, modern]);
  useEffect(
    () => () => {
      if (edgeFrame.current !== undefined) cancelAnimationFrame(edgeFrame.current);
    },
    [],
  );
  useLayoutEffect(() => {
    if (!navigation || !boundary || !ios) return;
    navigation.setOptions(
      nativeHeaderOptions({
        headerTransparent: transparentHeader,
        headerStyle: { backgroundColor: transparentHeader ? "transparent" : color.surface },
        headerBlurEffect: nativeScroll && !modern ? "systemMaterial" : "none",
      }),
    );
  }, [navigation, boundary, ios, nativeScroll, transparentHeader, modern, color.surface]);
  const status =
    connectionStatus && boundary && (live === "offline" || live === "signedOut") ? (
      <View style={{ paddingHorizontal: 16, paddingVertical: 6 }} accessibilityLiveRegion="polite">
        <Body small muted>
          {t(`native.connection.${live}`)}
        </Body>
      </View>
    ) : null;
  const top =
    status || header || (boundary ? title : inheritedHeader) ? (
      <>
        {!boundary && inheritedHeader}
        {boundary && title && <TitleRow title={title} inset={!scroll} />}
        {status}
        {header}
      </>
    ) : null;
  const content = (
    <View
      collapsable={false}
      style={[
        {
          flex: 1,
          backgroundColor: sidebarSurface ? color.sidebar : color.surface,
        },
        style,
      ]}
    >
      {background && (
        <AccountImage uri={background} style={[StyleSheet.absoluteFill, { opacity: 0.08 }]} />
      )}
      <ContentArea
        enabled={!!navigation && safeArea}
        allowDivision={allowDivision}
        scrollInsets={nativeScroll}
        inheritedHeaderInset={boundary ? undefined : inheritedScrollInset}
      >
        <ScrollEdgeAttachment value={boundary ? attachEdges : inheritedEdges}>
          <ScrollingHeader value={top}>
            <PaddedContent value={scroll}>
              {scroll ? (
                <Scroll
                  ref={scrollRef}
                  keyboardShouldPersistTaps="handled"
                  keyboardDismissMode="interactive"
                  contentContainerStyle={{
                    paddingHorizontal: 16,
                    paddingTop: 12,
                    paddingBottom: 40,
                    gap: 12,
                    width: "100%",
                    maxWidth: navigation ? 720 : 560,
                    alignSelf: "center",
                  }}
                >
                  {children}
                </Scroll>
              ) : (
                children
              )}
            </PaddedContent>
          </ScrollingHeader>
        </ScrollEdgeAttachment>
      </ContentArea>
    </View>
  );
  return form ? <NativeForm>{content}</NativeForm> : content;
}
// Screen's scrolling primitive also serves layouts that own their scrolling content.
export function Scroll({ children, ...props }: ComponentProps<typeof ScrollView>) {
  const header = useContext(ScrollingHeader);
  const insets = useScrollInsets(props.horizontal);
  const style = StyleSheet.flatten(props.contentContainerStyle);
  const gap = style?.rowGap ?? style?.gap ?? 0;
  const clearance = Math.max(0, insets.top - (typeof gap === "number" ? gap : 0));
  const onLayout = useScrollEdgeAttachment(props.horizontal ? undefined : props.onLayout);
  return (
    <ScrollView
      {...scrollInsetsDefaults}
      {...props}
      {...insets.props}
      onLayout={props.horizontal ? props.onLayout : onLayout}
    >
      <ScrollingHeader value={props.horizontal ? header : null}>
        {insets.top > 0 && <View style={{ height: clearance }} />}
        {!props.horizontal && header}
        {children}
      </ScrollingHeader>
    </ScrollView>
  );
}
function NativeForm({ children }: { children: ReactNode }) {
  const navigation = useNavigation(),
    color = usePalette(),
    [submit, setSubmit] = useState<ButtonAction>();
  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: createHeaderFallback(submit, color.accent),
      unstable_headerRightItems: () =>
        submit
          ? [
              {
                ...createHeaderAction(
                  submit.title,
                  submit.onPress,
                  { type: "sfSymbol", name: "checkmark" },
                  submit.disabled,
                  { identifier: "form-submit" },
                ),
                variant: "done",
              },
            ]
          : [],
    });
  }, [navigation, submit, color.accent]);
  return <FormAction value={setSubmit}>{children}</FormAction>;
}
export function Pager({
  offset,
  total,
  limit = 25,
  onChange,
  noun,
}: {
  offset: number;
  total: number | undefined;
  limit?: number;
  onChange: (offset: number) => void;
  noun: string;
}) {
  if (!offset && (total === undefined || total <= limit)) return null;
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        paddingVertical: 16,
      }}
    >
      <Button
        compact
        title={t("shell.ui.previousPage", { noun })}
        disabled={!offset}
        onPress={() => onChange(Math.max(0, offset - limit))}
      />
      {total !== undefined && (
        <Body small muted>
          {t("shell.ui.pageRange", {
            from: formatNumber(total ? offset + 1 : 0),
            to: formatNumber(Math.min(total, offset + limit)),
            total: formatNumber(total),
          })}
        </Body>
      )}
      <Button
        compact
        title={t("shell.ui.nextPage", { noun })}
        disabled={total === undefined || offset + limit >= total}
        onPress={() => onChange(offset + limit)}
      />
    </View>
  );
}
export function List<T>({
  onRefresh,
  ...props
}: Omit<LegendListProps<T>, "onRefresh" | "refreshing"> & {
  onRefresh?: () => Promise<unknown>;
}) {
  const onLayout = useScrollEdgeAttachment(props.onLayout);
  const headerInset = useContext(ScrollHeaderInset);
  const insets = useScrollInsets(props.horizontal);
  const color = usePalette(),
    sidebar = useContext(SidebarSurface);
  const list = useRef<LegendListRef>(null),
    resetFrame = useRef<number | undefined>(undefined),
    interacted = useRef(false),
    collectionKey = useRef(props.dataKey);
  const resetCollectionScroll = useCallback(() => {
    if (props.dataKey === undefined || interacted.current) return;
    if (resetFrame.current !== undefined) cancelAnimationFrame(resetFrame.current);
    resetFrame.current = requestAnimationFrame(() => {
      // UIKit's search/keyboard presentation can reset the raw offset to zero. Legend's
      // public scrollToOffset and RN's default command both clamp against unadjusted
      // contentInset. Permit the measured negative bar offset on replaceable collections;
      // UIKit retains automatic keyboard and bottom-bar adjustment.
      if (!interacted.current)
        list.current
          ?.getNativeScrollRef()
          ?.scrollTo({ y: insets.manual ? 0 : -headerInset, animated: false });
    });
  }, [headerInset, props.dataKey, insets.manual]);
  useLayoutEffect(() => {
    if (collectionKey.current !== props.dataKey) {
      interacted.current = false;
      collectionKey.current = props.dataKey;
    }
  }, [props.dataKey]);
  useLayoutEffect(resetCollectionScroll, [resetCollectionScroll]);
  useEffect(() => {
    if (props.dataKey === undefined || Platform.OS !== "ios") return undefined;
    const keyboard = Keyboard.addListener("keyboardDidShow", resetCollectionScroll);
    return () => keyboard.remove();
  }, [props.dataKey, resetCollectionScroll]);
  useEffect(
    () => () => {
      if (resetFrame.current !== undefined) cancelAnimationFrame(resetFrame.current);
    },
    [],
  );
  // The section whose heading has passed the bars' edge is drawn pinned there, over the list.
  // Legend's own pinning runs on the native driver, and React Native ignores a new position for a
  // view the driver has moved until the next scroll event: collapsing a section left headings
  // over rows.
  const pins = props.stickyHeaderIndices,
    scrollY = useRef(insets.manual ? 0 : -headerInset),
    lead = useRef(0),
    told = useRef(0);
  const [pin, setPin] = useState({ index: -1, shift: 0 });
  function place() {
    const state = list.current?.getState();
    const next =
      state && pins?.length
        ? pinnedSection(
            pins,
            scrollY.current + headerInset - lead.current,
            state.positionAtIndex,
            state.sizeAtIndex,
          )
        : { index: -1, shift: 0 };
    setPin((current) =>
      current.index === next.index && current.shift === next.shift ? current : next,
    );
  }
  const [refreshing, setRefreshing] = useState(false),
    header = useContext(ScrollingHeader);
  const original = props.ListHeaderComponent;
  const listHeader =
    header || insets.top > 0 || pins?.length ? (
      <View
        onLayout={(event) => {
          lead.current = event.nativeEvent.layout.height;
          place();
        }}
      >
        {insets.top > 0 && <View style={{ height: insets.top }} />}
        {header}
        {isValidElement(original) ? original : original ? createElement(original) : null}
      </View>
    ) : (
      original
    );
  async function refresh() {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
    } catch {
      /* The owning query renders the failure; this state tracks only the gesture. */
    } finally {
      setRefreshing(false);
    }
  }
  // Where no bar covers the band above the pinned section, as on an open iPhone Duo whose bar
  // stands at the side, rows would show above it, so the band is closed.
  const band = insets.manual && !!pins?.length ? headerInset : 0;
  const pinned = pin.index >= 0 ? props.data?.[pin.index] : undefined;
  return (
    <ScrollingHeader value={null}>
      {band > 0 && (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            zIndex: 1,
            top: 0,
            start: 0,
            end: 0,
            height: band,
            backgroundColor: sidebar ? color.sidebar : color.surface,
          }}
        />
      )}
      {pinned !== undefined && props.data && props.renderItem && (
        <View
          style={{
            position: "absolute",
            zIndex: 1,
            top: headerInset,
            start: 0,
            end: 0,
            overflow: "hidden",
          }}
        >
          <View style={{ transform: [{ translateY: pin.shift }] }}>
            {props.renderItem({
              data: props.data,
              extraData: props.extraData,
              index: pin.index,
              item: pinned,
              type: undefined,
            })}
          </View>
        </View>
      )}
      <LegendList
        recycleItems
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        {...scrollInsetsDefaults}
        {...props}
        {...insets.props}
        ref={list}
        {...(insets.manual ? { progressViewOffset: props.progressViewOffset ?? headerInset } : {})}
        scrollToOverflowEnabled={
          props.scrollToOverflowEnabled ?? (props.dataKey !== undefined && headerInset > 0)
        }
        onContentSizeChange={(width, height) => {
          resetCollectionScroll();
          place();
          props.onContentSizeChange?.(width, height);
        }}
        stickyHeaderIndices={[]}
        {...(pins?.length ? { scrollEventThrottle: 16 } : {})}
        onScrollBeginDrag={(event) => {
          interacted.current = true;
          props.onScrollBeginDrag?.(event);
        }}
        onScroll={(event) => {
          scrollY.current = event.nativeEvent.contentOffset.y;
          place();
          // The pinned section follows every frame; the owner keeps the rate it asked for.
          const now = Date.now();
          if (now - told.current < (props.scrollEventThrottle ?? 0)) return;
          told.current = now;
          props.onScroll?.(event);
        }}
        onLayout={onLayout}
        ListHeaderComponent={listHeader}
        // Recycled rows memoize data; renderer state also owns selection and active styling.
        extraData={props.extraData ?? props.renderItem}
        refreshing={refreshing}
        {...(onRefresh
          ? {
              onRefresh: () => {
                void refresh();
              },
            }
          : {})}
      />
    </ScrollingHeader>
  );
}
export function Row({
  title,
  caption,
  leading,
  trailing,
  overline,
  metadata,
  onPress,
  onLongPress,
  selected,
  active = false,
  dense = false,
  compact = false,
  disabled = false,
  accessibilityLabel,
  style,
  interaction = "navigate",
  emphasized = false,
  captionLines,
  sidebar = false,
  subdued = false,
  struck = false,
}: {
  title: string;
  caption?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  overline?: string;
  metadata?: ReactNode;
  onPress: () => void;
  onLongPress?: (() => void) | undefined;
  selected?: boolean | undefined;
  active?: boolean;
  dense?: boolean;
  compact?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
  interaction?: "navigate" | "choice" | "action" | "content";
  emphasized?: boolean;
  captionLines?: number;
  sidebar?: boolean;
  subdued?: boolean;
  struck?: boolean;
}) {
  const color = usePalette();
  const suppliedPadding = StyleSheet.flatten(style)?.paddingVertical;
  const verticalPadding =
    typeof suppliedPadding === "number" ? suppliedPadding : compact || dense ? 10 : 12;
  const padded = useContext(PaddedContent);
  const highlightInset = sidebar ? 0 : padded || compact ? -8 : 8;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{
        ...(selected !== undefined || active ? { selected: selected ?? active } : {}),
        disabled,
      }}
      disabled={disabled}
      hitSlop={highlightInset < 0 ? { left: -highlightInset, right: -highlightInset } : undefined}
      onLongPress={onLongPress}
      onPress={() => {
        Keyboard.dismiss();
        onPress();
      }}
      style={[
        {
          flexDirection: "row",
          alignItems: "center",
          minHeight: 44,
          paddingVertical: verticalPadding,
          paddingHorizontal: sidebar ? 12 : compact || padded ? 0 : 16,
          gap: 12,
          opacity: disabled ? 0.45 : 1,
        },
        style,
      ]}
    >
      {({ pressed }) => (
        <>
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              start: highlightInset,
              end: highlightInset,
              top: 2,
              bottom: 2,
              borderRadius: 10,
              backgroundColor: active || pressed ? color.selection : "transparent",
            }}
          />
          {leading}
          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            {!sidebar && !active && (
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  start: 0,
                  // Runs from the text to the edge of whatever clips the list, past the trailing item.
                  end: -1000,
                  bottom: -verticalPadding,
                  height: StyleSheet.hairlineWidth,
                  backgroundColor: color.line,
                }}
              />
            )}
            {overline && (
              <Text
                style={{
                  color: color.muted,
                  fontSize: 12,
                  fontWeight: "500",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {overline}
              </Text>
            )}
            <Text
              style={{
                color: subdued ? color.muted : sidebar ? color.sidebarForeground : color.foreground,
                textDecorationLine: struck ? "line-through" : "none",
                fontSize: compact ? 15 : dense ? 16 : 17,
                fontWeight: emphasized ? "600" : dense ? "500" : "400",
                lineHeight: 22,
                letterSpacing: -0.2,
              }}
            >
              {title}
            </Text>
            {caption && (
              <Text
                numberOfLines={captionLines}
                style={{
                  color: color.muted,
                  fontSize: 13,
                  lineHeight: 18,
                }}
              >
                {caption}
              </Text>
            )}
            {metadata && (
              <View style={[styles.actions, { columnGap: 10, rowGap: 2 }]}>{metadata}</View>
            )}
          </View>
          {trailing ??
            ((selected || interaction === "navigate") && (
              <DecorativeIcon
                name={
                  selected ? "checkmark" : I18nManager.isRTL ? "chevron-back" : "chevron-forward"
                }
                size={selected ? 18 : 15}
                color={selected ? color.accent : color.muted}
                accessible={false}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              />
            ))}
        </>
      )}
    </Pressable>
  );
}
export function TicketRow({
  ticket,
  onPress,
  onLongPress,
  selected,
  active = false,
  selecting = false,
  showProject = false,
  eligibilityFiltered = false,
  density = "compact",
}: {
  ticket: Pick<Ticket, "id" | "projectId" | "key" | "title" | "status"> &
    Partial<Ticket> & {
      readiness?: Readiness | undefined;
      unreadCommentCount?: number | undefined;
    };
  onPress: () => void;
  onLongPress?: (() => void) | undefined;
  selected?: boolean | undefined;
  active?: boolean;
  selecting?: boolean;
  showProject?: boolean;
  eligibilityFiltered?: boolean;
  density?: "standard" | "compact" | "schedule";
}) {
  const schedule = density === "schedule";
  const color = usePalette(),
    projects = useAllProjects(),
    now = useNow();
  const project = showProject
    ? projects.data?.find((item) => item.id === ticket.projectId)
    : undefined;
  const overdue =
    !!ticket.dueAt &&
    new Date(ticket.dueAt).getTime() < now &&
    !["done", "cancelled"].includes(ticket.status);
  const closed = closedStates.some((state) => state === ticket.status);
  const readinessItems = ticket.readiness
    ? readinessRowItems(ticket.readiness, {
        archived: ticket.archived ?? false,
        includeRoutine: (!closed && Boolean(ticket.automationReady)) || eligibilityFiltered,
      })
    : [];
  const readinessText = readinessItems.length ? formatReadinessSummary(readinessItems) : "";
  const readinessTone = readinessItems.some((item) => item.kind === "recovery")
    ? color.danger
    : readinessItems.some((item) => item.kind === "ready")
      ? color.accent
      : color.muted;
  const catalog = useTicketCatalog(ticket.projectId, ticket.stateId, ticket.assigneeId);
  const spoken = formatList([
    ticket.key,
    ticket.title,
    propertyDescription(
      { property: "status", value: ticket.status, stateId: ticket.stateId },
      catalog,
    ),
    ...(ticket.priority === undefined
      ? []
      : [propertyDescription({ property: "priority", value: ticket.priority }, catalog)]),
    ...(ticket.kind === undefined
      ? []
      : [propertyDescription({ property: "kind", value: ticket.kind }, catalog)]),
    ...(ticket.difficulty === undefined
      ? []
      : [propertyDescription({ property: "difficulty", value: ticket.difficulty }, catalog)]),
    ...(ticket.assigneeId === undefined
      ? []
      : [propertyDescription({ property: "assignee", value: ticket.assigneeId }, catalog)]),
    ...(ticket.labels?.length
      ? [
          t("ticket.tags.summary", {
            label: t("ticket.tags.labels"),
            tags: formatList(ticket.labels),
          }),
        ]
      : []),
    ...(ticket.scopes?.length
      ? [
          t("ticket.tags.summary", {
            label: t("ticket.tags.scopes"),
            tags: formatList(ticket.scopes),
          }),
        ]
      : []),
    ...(ticket.startAt || ticket.dueAt ? [ticketScheduleText(ticket)] : []),
    ...(ticket.unreadCommentCount
      ? [t("ticket.list.unreadComments", { count: ticket.unreadCommentCount })]
      : []),
    ...(readinessText ? [readinessText] : []),
  ]);
  return (
    <Row
      title={ticket.title}
      accessibilityLabel={spoken}
      dense
      subdued={ticket.status === "done" || ticket.status === "cancelled"}
      struck={ticket.status === "cancelled"}
      style={schedule ? { paddingVertical: 8, paddingHorizontal: 12 } : undefined}
      active={active}
      leading={
        <View style={{ alignSelf: "flex-start", paddingTop: 3 }}>
          <PropertyValue
            projectId={ticket.projectId}
            property="status"
            value={ticket.status}
            stateId={ticket.stateId ?? null}
            iconOnly
          />
        </View>
      }
      trailing={
        selecting ? (
          <DecorativeIcon
            name={selected ? "checkmark-circle" : "ellipse-outline"}
            size={22}
            color={selected ? color.accent : color.muted}
          />
        ) : ticket.assigneeId ? (
          <View style={{ alignSelf: "flex-start", paddingTop: 1 }}>
            <PropertyValue
              projectId={ticket.projectId}
              property="assignee"
              value={ticket.assigneeId}
              iconOnly
            />
          </View>
        ) : (
          false
        )
      }
      metadata={
        <View style={{ gap: 4 }}>
          <TicketTags
            projectId={ticket.projectId}
            tags={ticket.labels ?? []}
            scopes={density === "standard" ? (ticket.scopes ?? []) : []}
            preview={density !== "standard"}
            prefix={
              <>
                {project && (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <ProjectIcon project={project} size={14} />
                    <Body muted small>
                      {project.name}
                    </Body>
                  </View>
                )}
                <Text style={{ color: color.muted, fontSize: 13, fontVariant: ["tabular-nums"] }}>
                  {ticket.key}
                </Text>
                {!schedule && (ticket.unreadCommentCount ?? 0) > 0 && (
                  <View
                    accessibilityLabel={t("ticket.list.unreadComments", {
                      count: ticket.unreadCommentCount ?? 0,
                    })}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 3,
                      backgroundColor: tintedSurface(color.surface, color.foreground, color.accent),
                      paddingHorizontal: 6,
                      paddingVertical: 1,
                      borderRadius: 5,
                    }}
                  >
                    <Text
                      style={{
                        color: color.accent,
                        fontSize: 12,
                        fontWeight: "600",
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {formatNumber(ticket.unreadCommentCount ?? 0)}
                    </Text>
                  </View>
                )}
                {ticket.priority !== undefined && ticket.priority !== "none" && (
                  <PropertyValue
                    projectId={ticket.projectId}
                    property="priority"
                    value={ticket.priority}
                    // What needs attention first says so in words; the rest stay a glyph.
                    {...(ticket.priority === "urgent" || ticket.priority === "high"
                      ? { pill: true }
                      : { iconOnly: true })}
                  />
                )}
                {!schedule && ticket.kind !== undefined && (
                  <PropertyValue
                    projectId={ticket.projectId}
                    property="kind"
                    value={ticket.kind}
                    iconOnly
                  />
                )}
                {density === "standard" && ticket.difficulty && (
                  <PropertyValue
                    projectId={ticket.projectId}
                    property="difficulty"
                    value={ticket.difficulty}
                    iconOnly
                  />
                )}
                {!schedule && (ticket.dueAt || ticket.startAt) && (
                  <Text
                    accessibilityLabel={
                      ticket.dueAt
                        ? t("native.ticket.due", { date: formatDate(ticket.dueAt) })
                        : t("native.ticket.starts", { date: formatDate(ticket.startAt ?? "") })
                    }
                    style={{
                      color: overdue ? color.foreground : color.muted,
                      fontSize: 13,
                      lineHeight: 18,
                      ...(overdue
                        ? {
                            backgroundColor: tintedSurface(
                              color.surface,
                              color.foreground,
                              color.danger,
                            ),
                            paddingHorizontal: 7,
                            paddingVertical: 2,
                            borderRadius: 5,
                            overflow: "hidden",
                          }
                        : {}),
                    }}
                  >
                    {formatDate(ticket.dueAt ?? ticket.startAt ?? "", {
                      month: "short",
                      day: "numeric",
                    })}
                  </Text>
                )}
              </>
            }
          />
          {!schedule && readinessText !== "" && (
            <Text style={{ color: readinessTone, fontSize: 12, lineHeight: 16 }} numberOfLines={2}>
              {readinessText}
            </Text>
          )}
        </View>
      }
      onPress={onPress}
      onLongPress={onLongPress}
      selected={selected}
    />
  );
}

// Ticket surfaces share a single wrapping label/scope flow.
export function TicketTags({
  projectId,
  tags,
  scopes = [],
  preview = false,
  prefix,
}: {
  projectId: string;
  tags: string[];
  scopes?: string[];
  preview?: boolean;
  prefix?: ReactNode;
}) {
  const { api } = useConnection(),
    color = usePalette(),
    { fontScale } = useWindowDimensions();
  const catalog = useQuery({
    ...api.query("list_project_labels", { projectId }),
    enabled: tags.length > 0,
  });
  const gap = 6;
  const [available, setAvailable] = useState(0),
    [prefixWidth, setPrefixWidth] = useState(0),
    [widths, setWidths] = useState<Record<string, number>>({});
  const items = [
    ...tags.map((tag) => ({ tag, kind: "label" as const })),
    ...scopes.map((tag) => ({ tag, kind: "scope" as const })),
  ];
  const keyOf = (item: { tag: string; kind: string }) => `${fontScale}:${item.kind}:${item.tag}`;
  const overflowKey = `${fontScale}:overflow:${items.length}`;
  const measured =
    items.every((item) => widths[keyOf(item)] !== undefined) && widths[overflowKey] !== undefined;
  const count = !preview
    ? items.length
    : measured
      ? inlineItemCount(
          items.map((item) => widths[keyOf(item)] ?? 0),
          Math.max(0, available - (prefix ? prefixWidth + gap : 0)),
          widths[overflowKey] ?? 0,
          gap,
        )
      : 0;
  const label = formatList([
    ...(tags.length
      ? [t("ticket.tags.summary", { label: t("ticket.tags.labels"), tags: formatList(tags) })]
      : []),
    ...(scopes.length
      ? [t("ticket.tags.summary", { label: t("ticket.tags.scopes"), tags: formatList(scopes) })]
      : []),
  ]);
  function measure(key: string, width: number) {
    setWidths((previous) => (previous[key] === width ? previous : { ...previous, [key]: width }));
  }
  const chip = (item: { tag: string; kind: "label" | "scope" }, measuring = false) => (
    <TicketTag
      key={keyOf(item)}
      tag={item.tag}
      kind={item.kind}
      color={catalog.data?.find((entry) => entry.name === item.tag)?.color ?? "gray"}
      {...(measuring
        ? { onLayout: (event) => measure(keyOf(item), event.nativeEvent.layout.width) }
        : {})}
    />
  );
  if (!items.length && !prefix) return null;
  return (
    <View
      accessible
      accessibilityLabel={label}
      onLayout={preview ? (event) => setAvailable(event.nativeEvent.layout.width) : undefined}
      style={[
        { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: gap, rowGap: 4 },
        preview && { width: "100%", minHeight: 22 },
      ]}
    >
      {prefix}
      {prefix && (
        // Marks where the leading items end on their line; the labels get the rest of it. The
        // items wrap in this row itself: a nested row is laid out in a width rounded a float's
        // error below its own content, which sent its last item to a second line.
        <View
          style={{ width: 0, height: 0, marginStart: -gap }}
          onLayout={(event) => setPrefixWidth(event.nativeEvent.layout.x)}
        />
      )}
      {items.slice(0, count).map((item) => chip(item))}
      {count < items.length && (
        <Text
          style={{ color: color.muted, fontSize: 12, lineHeight: 18 }}
        >{`+${formatNumber(items.length - count)}`}</Text>
      )}
      {preview && (
        <View
          pointerEvents="none"
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{
            position: "absolute",
            start: 0,
            top: 0,
            width: "100%",
            flexDirection: "row",
            flexWrap: "wrap",
            gap,
            opacity: 0,
          }}
        >
          {items.map((item) => chip(item, true))}
          <Text
            onLayout={(event) => measure(overflowKey, event.nativeEvent.layout.width)}
            style={{ fontSize: 12, lineHeight: 18 }}
          >{`+${formatNumber(items.length)}`}</Text>
        </View>
      )}
    </View>
  );
}

// What narrows a list: a search, a filter, a saved view. Tapping the chip removes it.
export function RemovableSummary({
  value,
  label,
  icon = "search",
  onClear,
}: {
  value: string;
  label: string;
  icon?: ComponentProps<typeof Ionicons>["name"];
  onClear: () => void;
}) {
  const color = usePalette();
  return value.trim() ? (
    <Button
      compact
      title={value}
      accessibilityLabel={t("native.labelValue", { label, value })}
      leading={<DecorativeIcon name={icon} size={14} color={color.muted} />}
      trailing={<DecorativeIcon name="close" size={14} color={color.muted} />}
      onPress={onClear}
    />
  ) : null;
}

export function ContextBar({ children }: { children: ReactNode }) {
  const padded = useContext(PaddedContent);
  return (
    <View
      style={{
        paddingHorizontal: padded ? 0 : 16,
        paddingVertical: 6,
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 8,
      }}
    >
      {children}
    </View>
  );
}
// Compatibility entrypoint for relationships and schedules, using the common property renderer.
export function Status({ ticket }: { ticket: Pick<Ticket, "projectId" | "status" | "stateId"> }) {
  return (
    <PropertyValue
      projectId={ticket.projectId}
      property="status"
      value={ticket.status}
      stateId={ticket.stateId}
    />
  );
}
// A mention has nothing to open, so it reads as emphasized "@Name" text instead of a link.
class MarkdownRenderer extends Renderer {
  override link(...[children, href, styles, title]: Parameters<Renderer["link"]>) {
    return href.startsWith(mentionScheme)
      ? this.text(children, { ...styles, fontWeight: "600" })
      : super.link(children, href, styles, title);
  }
}
const markdownRenderer = new MarkdownRenderer();
const monospace = { fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace", fontSize: 14 };
export function Markdown({ children }: { children: string }) {
  const colorScheme = useColorScheme(),
    color = usePalette();
  const theme = useMemo(
    () => ({
      colors: {
        text: color.foreground,
        link: color.accent,
        border: color.line,
        code: color.background,
      },
    }),
    [color],
  );
  const elements = useMarkdown(children, {
    tokenizer: markdownTokenizer,
    colorScheme: colorScheme === "dark" ? "dark" : "light",
    theme,
    renderer: markdownRenderer,
    styles: {
      text: { fontSize: 16, lineHeight: 24 },
      h1: { fontSize: 22, lineHeight: 28, fontWeight: "700", borderBottomWidth: 0 },
      h2: { fontSize: 19, lineHeight: 25, fontWeight: "600", borderBottomWidth: 0 },
      h3: { fontSize: 17, lineHeight: 23, fontWeight: "600" },
      h4: { fontSize: 16, lineHeight: 22, fontWeight: "600" },
      code: { backgroundColor: color.background, borderRadius: 10, padding: 12 },
      codespan: { ...monospace, fontStyle: "normal", backgroundColor: color.background },
      codeText: { ...monospace, color: color.foreground, lineHeight: 20 },
      blockquote: {
        borderLeftWidth: 3,
        borderLeftColor: color.line,
        paddingLeft: 12,
        marginVertical: 4,
        opacity: 1,
      },
    },
  });
  return <View>{elements}</View>;
}
export const styles = StyleSheet.create({
  button: {
    minHeight: 44,
    minWidth: 44,
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  field: { gap: 6 },
  label: { fontSize: 13, fontWeight: "500" },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 12,
    minHeight: 46,
    fontSize: 16,
  },
  heading: { fontSize: 22, lineHeight: 28, fontWeight: "700", letterSpacing: -0.4 },
  check: { minHeight: 46, flexDirection: "row", alignItems: "center", gap: 10 },
  modal: { flex: 1, justifyContent: "flex-end" },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
});
