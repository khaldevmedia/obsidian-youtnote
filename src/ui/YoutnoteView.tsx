import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import classNames from 'classnames';
import { requestUrl, setIcon, Platform } from 'obsidian';
import Sortable, { SortableEvent } from 'sortablejs';
import { YouTubeIframeAdapter } from '../PlayerAdapter';
import { PlaybackPositionMemory, seekToSelection } from '../playback';
import { VideoId, NoteId, Video, Note, TranscriptEntry } from '../types';
import type { VideoSelectionRequest } from '../types';
import { VideoListItem } from './VideoListItem';
import { NoteListItem } from './NoteListItem';
import { TranscriptListItem } from './TranscriptListItem';
import { AlertModal, AIGenerationModal, ConfirmModal, MISSING_AI_API_KEY_MESSAGE, showAISetupModal } from './MessageBoxes';
import { getAINoteGenerationSetupError } from '../ai/registry';
import { showYoutnoteNotice } from '../notices';
import { YoutubePluginViewProps } from '../types';
import {
    findActiveCaptionIndex,
    formatTranscriptTimestamp,
    transcriptUsesHours
} from '../transcript';
import {
    compareNotes,
    extractYouTubeId,
    extractYouTubePlaylistId,
    normalizeYouTubeUrl,
    parseTimestampInput,
    calculateTotalWords,
    calculateTotalCharacters,
    formatSecondsToDisplay
} from '../utils';
import { PlaylistImportModal } from './PlaylistImportModal';
import type { PlaylistEntry } from '../playlist';



function useTranscriptFloatingButton(icon: string) {
    const pointerStartedRef = useRef(false);
    const setButtonRef = useCallback((el: HTMLButtonElement | null) => {
        pointerStartedRef.current = false;
        if (el) {
            el.empty();
            setIcon(el, icon);
        }
    }, [icon]);
    const onPointerDown = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
        pointerStartedRef.current = event.isPrimary && event.button === 0;
    }, []);
    const onPointerCancel = useCallback(() => {
        pointerStartedRef.current = false;
    }, []);
    const onPointerLeave = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
        if (event.buttons > 0) {
            pointerStartedRef.current = false;
        }
    }, []);
    const acceptClick = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
        const wasArmed = pointerStartedRef.current;
        pointerStartedRef.current = false;
        const isPointerActivation =
            event.detail > 0 || Boolean((event.nativeEvent as PointerEvent).pointerType);
        if (isPointerActivation && !wasArmed) {
            event.preventDefault();
            event.stopPropagation();
            return false;
        }
        return true;
    }, []);
    return { setButtonRef, onPointerDown, onPointerCancel, onPointerLeave, acceptClick };
}

function useAutoplayPolicy(enabled: boolean) {
    const policy = useRef({ enabled });
    if (policy.current.enabled !== enabled) policy.current = { enabled };
    return policy;
}

export const YoutubePluginView: React.FC<YoutubePluginViewProps> = ({ 
    app,
    view,
    settings, 
    videos, 
    notes, 
    activeVideoId,
    videoSelectionRequest,
    setActiveVideoId,
    onUpdateVideos,
    onUpdateNotes,
    onExportSingleVideo,
    onExportAllVideos,
    videoTaskState,
    onFetchTranscript,
    onGenerateAINotes,
    onCancelVideoTasks,
    onOpenAISettings,
    readOnly,
    canConvert,
    conversionPending,
    onRequestConversion
}) => {
    const renderMutationGuard = view.getMutationGuard();
    const activeVideoNotes = useMemo(
        () => notes
            .filter(n => n.videoId === activeVideoId)
            .sort(compareNotes),
        [notes, activeVideoId]
    );
    const activeVideoTimestampedNotes = useMemo(
        () => activeVideoNotes.filter(note => note.isGeneral !== true && note.timestampSec !== -1),
        [activeVideoNotes]
    );
    const activeVideo = useMemo(
        () => videos.find(v => v.id === activeVideoId),
        [videos, activeVideoId]
    );
    const activeVideoUrl = activeVideo?.url ?? null;
    const hasGeneralNote = useMemo(
        () => activeVideoNotes.some(n => n.isGeneral === true || n.timestampSec === -1),
        [activeVideoNotes]
    );
    const maxDuration = activeVideo?.durationSec || 0;

    // State for notes search (active video only)
    const [searchQuery, setSearchQuery] = useState('');

    const filteredVideoNotes = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        if (!q) return activeVideoNotes;
        return activeVideoNotes.filter(note => {
            if (note.bodyMarkdown.toLowerCase().includes(q)) return true;
            const isGeneral = note.isGeneral === true || note.timestampSec === -1;
            if (isGeneral) return false;
            return formatSecondsToDisplay(note.timestampSec, maxDuration).toLowerCase().includes(q);
        });
    }, [activeVideoNotes, searchQuery, maxDuration]);
    const activeVideoStats = useMemo(() => {
        const noteBodies = activeVideoNotes.map(n => n.bodyMarkdown);
        return {
            words: calculateTotalWords(noteBodies),
            characters: calculateTotalCharacters(noteBodies),
        };
    }, [activeVideoNotes]);

    const activeTranscript = useMemo(() => activeVideo?.transcript ?? [], [activeVideo]);
    const hasTranscript = activeTranscript.length > 0;
    const transcriptUseHours = transcriptUsesHours(activeTranscript, maxDuration);
    const filteredTranscript = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        return activeTranscript
            .map((entry, index) => ({
                entry,
                index,
                display: formatTranscriptTimestamp(entry.startMs, transcriptUseHours),
            }))
            .filter(item => !q || item.entry.text.toLowerCase().includes(q) || item.display.includes(q));
    }, [activeTranscript, searchQuery, transcriptUseHours]);

    const iframeRef = useRef<HTMLIFrameElement>(null);
    const playerAdapterRef = useRef<YouTubeIframeAdapter | null>(null);
    const adapterIframeRef = useRef<HTMLIFrameElement | null>(null);
    const videoListRef = useRef<HTMLDivElement>(null);
    const transcriptListRef = useRef<HTMLDivElement>(null);
    const transcriptSyncButtonRef = useRef<HTMLButtonElement>(null);
    const exportButtonRef = useRef<HTMLButtonElement>(null);
    const exportAllButtonRef = useRef<HTMLButtonElement>(null);
    const mergeNotesButtonRef = useRef<HTMLButtonElement>(null);
    const addGeneralNoteButtonRef = useRef<HTMLButtonElement>(null);
    const [isPlayerReady, setIsPlayerReady] = useState(true);
    const playerTimeoutRef = useRef<ReturnType<typeof activeWindow.setTimeout> | null>(null);
    const videoLoadRequestRef = useRef(0);
    const playbackMemoryRef = useRef(new PlaybackPositionMemory());
    const loadedPlayerRef = useRef<{ adapter: YouTubeIframeAdapter; ytId: string } | null>(null);
    const latestSelectionRequestRef = useRef<VideoSelectionRequest | null>(null);
    latestSelectionRequestRef.current = videoSelectionRequest;
    const autoplayOnSelectPolicy = useAutoplayPolicy(settings.autoplayOnVideoSelect);
    const autoplayNextPolicy = useAutoplayPolicy(settings.autoplayNextVideo);
    const latestActiveVideoRef = useRef(activeVideo);
    latestActiveVideoRef.current = activeVideo;
    const playerErrorHandlerRef = useRef<((error: unknown) => void) | null>(null);

    // State for new video input
    const [newVideoUrl, setNewVideoUrl] = useState('');
    const [isFetchingMetadata, setIsFetchingMetadata] = useState(false);
    const addVideoBusyRef = useRef(false);
    const playlistImportModalRef = useRef<PlaylistImportModal | null>(null);
    const mountedRef = useRef(true);

    // State for transcript view
    const [showTranscript, setShowTranscript] = useState(false);
    const [activeTranscriptIndex, setActiveTranscriptIndex] = useState<number | null>(null);
    const [editingTranscriptIndex, setEditingTranscriptIndex] = useState<number | null>(null);
    const [followTranscriptPlayback, setFollowTranscriptPlayback] = useState(true);
    const [captionCenterRequest, setCaptionCenterRequest] = useState<number | null>(null);
    const isTranscriptFollowing = settings.autoScrollTranscript && followTranscriptPlayback;
    const isFetchingTranscript = videoTaskState.transcriptPhase !== null || videoTaskState.aiPhase === 'fetching-transcript';

    // State for expanded notes
    const [expandedNotes, setExpandedNotes] = useState<Set<NoteId>>(new Set());
    
    // State for active/highlighted note (last note that triggered a seek)
    const [activeNoteId, setActiveNoteId] = useState<NoteId | null>(null);
    
    // State for newly created note (to trigger scroll into view)
    const [newlyCreatedNoteId, setNewlyCreatedNoteId] = useState<NoteId | null>(null);

    // Tracks the last quick-added note so repeat taps at the same timestamp
    // can reuse it before the notes prop has propagated back.
    const lastQuickAddNoteRef = useRef<{ videoId: VideoId; timestampSec: number; noteId: NoteId } | null>(null);
    
    // State for editing note
    const [editingNoteId, setEditingNoteId] = useState<NoteId | null>(null);
    const [editNoteBody, setEditNoteBody] = useState('');
    
    // State for editing timestamp
    const [editingTimestampId, setEditingTimestampId] = useState<NoteId | null>(null);
    const [editTimestampValue, setEditTimestampValue] = useState('');
    const [timestampError, setTimestampError] = useState<string | null>(null);

    // State for resizable panes
    const paneWidthStorageKey = 'youtnote-plugin__notes-left-pane-width';
    const containerRef = useRef<HTMLDivElement>(null);
    const transcriptHeaderRef = useRef<HTMLDivElement>(null);
    const transcriptScrollTopButton = useTranscriptFloatingButton('chevron-up');
    const transcriptSyncFloatingButton = useTranscriptFloatingButton('locate-fixed');
    const [showTranscriptScrollTop, setShowTranscriptScrollTop] = useState(false);
    const [leftPaneWidth, setLeftPaneWidth] = useState<number>(50);
    const leftPaneWidthRef = useRef(leftPaneWidth);
    const [isResizing, setIsResizing] = useState(false);

    // Minimum widths in percentage
    const MIN_LEFT_WIDTH = 25;
    const MIN_RIGHT_WIDTH = 25;

    // Video player timeout message
    const TIMEOUT_TITLE = 'YouTube video player failed to load'
    const TIMEOUT_MESSAGE = 'The video player failed to load properly. Troubleshooting: Check your internet connection, close the tab and reopen it or restart Obsidian.'

    const isMobile = Platform.isMobile;
    const isStickyEnabled = isMobile && settings.pinOnPhone;
    
    // Video embedding blocked message
    const EMBEDDING_BLOCKED_TITLE = 'Video cannot be played in Obsidian'
    const EMBEDDING_BLOCKED_MESSAGE = 'This video has embedding disabled by its creator and cannot be played within Obsidian. You can still add notes with manually added timestamps, but you\'ll need to watch the video on YouTube directly.'

    // Reset expanded notes when video changes if not persisting
    useEffect(() => {
        if (!settings.persistExpandedState) {
            setExpandedNotes(new Set());
        }
        // Clear search query when switching to a different video
        setSearchQuery('');
        setActiveTranscriptIndex(null);
        setEditingTranscriptIndex(null);
        setFollowTranscriptPlayback(true);
        setCaptionCenterRequest(null);
    }, [activeVideoId, settings.persistExpandedState]);

    // Clear search and caption editing state when toggling between notes and transcript
    useEffect(() => {
        setSearchQuery('');
        setEditingTranscriptIndex(null);
        setFollowTranscriptPlayback(true);
        setCaptionCenterRequest(null);
    }, [showTranscript]);

    useEffect(() => {
        if (readOnly) {
            setEditingNoteId(null);
            setEditingTimestampId(null);
            setTimestampError(null);
            setEditingTranscriptIndex(null);
            setIsFetchingMetadata(false);
            playlistImportModalRef.current?.close();
        }
    }, [readOnly]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            playlistImportModalRef.current?.close();
            playlistImportModalRef.current = null;
        };
    }, []);
    
    // Handle singleExpandMode changes - collapse extra notes when switching to single mode
    useEffect(() => {
        if (settings.singleExpandMode && expandedNotes.size > 1) {
            setExpandedNotes(prev => {
                const next = new Set<NoteId>();
                // Keep only the active note expanded, or the first expanded note if no active note
                if (activeNoteId && prev.has(activeNoteId)) {
                    next.add(activeNoteId);
                } else {
                    const firstExpanded = Array.from(prev)[0];
                    if (firstExpanded) {
                        next.add(firstExpanded);
                    }
                }
                return next;
            });
        }
    }, [settings.singleExpandMode, activeNoteId]);

    // Forget the quick-add marker once its note is gone from props (e.g. after
    // deletion) so a later tap at the same timestamp creates a new note.
    useEffect(() => {
        const last = lastQuickAddNoteRef.current;
        if (last && !notes.some(n => n.id === last.noteId)) {
            lastQuickAddNoteRef.current = null;
        }
    }, [notes]);

    // Use a ref for videos so we can access the latest state in the async onReady callback without adding it to dependencies
    const videosRef = useRef(videos);
    useEffect(() => {
        videosRef.current = videos;
    }, [videos]);

    useEffect(() => {
        leftPaneWidthRef.current = leftPaneWidth;
    }, [leftPaneWidth]);

    useEffect(() => {
        let isMounted = true;

        const loadStoredPaneWidth = () => {
            try {
                const savedWidth = app.loadLocalStorage(paneWidthStorageKey);
                if (!isMounted) {
                    return;
                }
                if (savedWidth) {
                    const parsedWidth = Number.parseFloat(savedWidth);
                    if (!Number.isNaN(parsedWidth)) {
                        setLeftPaneWidth(parsedWidth);
                        leftPaneWidthRef.current = parsedWidth;
                    }
                }
            } catch (err) {
                console.error('Failed to load pane width from local storage:', err);
            }
        };

        loadStoredPaneWidth();

        return () => {
            isMounted = false;
        };
    }, [app, paneWidthStorageKey]);

    useEffect(() => {
        if (exportButtonRef.current) {
            setIcon(exportButtonRef.current, 'file-down');
        }
        if (exportAllButtonRef.current) {
            setIcon(exportAllButtonRef.current, 'file-down');
        }
        if (mergeNotesButtonRef.current) {
            setIcon(mergeNotesButtonRef.current, 'list-plus');
        }
        if (addGeneralNoteButtonRef.current) {
            setIcon(addGeneralNoteButtonRef.current, 'file-plus');
        }
        if (transcriptSyncButtonRef.current) {
            setIcon(transcriptSyncButtonRef.current, 'locate-fixed');
        }
    }, [activeVideoId, activeVideoNotes.length, activeVideoTimestampedNotes.length, videos.length, notes.length, hasGeneralNote, showTranscript, hasTranscript]);

    useEffect(() => {
        if (!readOnly && videoListRef.current) {
            const guard = renderMutationGuard;
            const sortable = Sortable.create(videoListRef.current, {
                handle: '.youtnote-plugin__drag-handle',
                animation: 150,
                forceFallback: true,
                fallbackOnBody: true,
                onEnd: (evt: SortableEvent) => {
                    if (!guard()) return;
                    const oldIndex = evt.oldIndex!;
                    const newIndex = evt.newIndex!;
                    if (oldIndex !== newIndex) {
                        const newVideos = [...videosRef.current];
                        const [moved] = newVideos.splice(oldIndex, 1);
                        newVideos.splice(newIndex, 0, moved);
                        onUpdateVideos(newVideos);
                    }
                }
            });
            return () => {
                sortable.destroy();
            };
        }
    }, [onUpdateVideos, readOnly, videos]);

    useEffect(() => {
        const requestId = ++videoLoadRequestRef.current;
        const currentActiveVideo = activeVideo;
        const file = view.file;
        const isLatestRequest = () =>
            videoLoadRequestRef.current === requestId
            && view.file === file
            && latestActiveVideoRef.current?.id === currentActiveVideo?.id
            && latestActiveVideoRef.current?.url === currentActiveVideo?.url;
        const memory = playbackMemoryRef.current;
        memory.stopTracking();

        const selectionRequest = latestSelectionRequestRef.current;
        const advanceSelection = selectionRequest !== null
            && selectionRequest.source === 'video-ended'
            && selectionRequest.id === activeVideoId;
        const policy = advanceSelection ? autoplayNextPolicy : autoplayOnSelectPolicy;
        const autoplayRequest = selectionRequest !== null
            && selectionRequest.id === activeVideoId
            && (advanceSelection || selectionRequest.source === 'manual')
            && policy.current.enabled
            ? { request: selectionRequest, policy: policy.current } : null;
        let advanceAutoplayTimedOut = false;
        const isAutoplayRequested = () => autoplayRequest !== null
            && latestSelectionRequestRef.current === autoplayRequest.request
            && policy.current === autoplayRequest.policy
            && !advanceAutoplayTimedOut;
        let unsubscribeEnded: (() => void) | undefined;
        let loadFailed = false;
        let advanceRequested = false;
        const reportAdvanceFailure = () => {
            if (advanceSelection) showYoutnoteNotice('Could not play the next video. Select another video to continue.', { severity: 'error' });
        };

        const clearPlayerTimeout = () => {
            if (playerTimeoutRef.current) {
                window.clearTimeout(playerTimeoutRef.current);
                playerTimeoutRef.current = null;
            }
        };

        const startPlayerLoadTimeout = () => {
            clearPlayerTimeout();
            playerTimeoutRef.current = window.setTimeout(() => {
                if (!isLatestRequest()) return;
                if (advanceSelection) advanceAutoplayTimedOut = true;
                new AlertModal(app, TIMEOUT_TITLE, TIMEOUT_MESSAGE).open();
                setIsPlayerReady(true);
                playerTimeoutRef.current = null;
            }, 10000);
        };

        const cleanupPlayerEffect = () => {
            videoLoadRequestRef.current++;
            unsubscribeEnded?.();
            playerErrorHandlerRef.current = null;
            clearPlayerTimeout();
            memory.stopTracking();
            loadedPlayerRef.current = null;
        };

        const restoreAndTrack = async (adapter: YouTubeIframeAdapter, targetYtId: string) => {
            if (loadFailed || !isLatestRequest()) return;
            loadedPlayerRef.current = { adapter, ytId: targetYtId };
            const session = memory.version;
            let saved = memory.isEnabled() ? memory.get(targetYtId) : undefined;
            if (saved !== undefined && saved > 0) {
                const duration = await adapter.getDuration();
                if (loadFailed || !isLatestRequest()) return;
                const targetDuration = duration > 0 ? duration : currentActiveVideo?.durationSec ?? 0;
                if (advanceSelection && isAutoplayRequested() && targetDuration > 0 && saved >= targetDuration) saved = 0;
                if (duration > 0) saved = Math.min(saved, duration);
                if (saved > 0) {
                    await adapter.seekAndPause(saved, () =>
                        !loadFailed && isLatestRequest() && memory.isEnabled() && memory.version === session);
                }
            }
            if (loadFailed || !isLatestRequest()) return;
            memory.startTracking(adapter, targetYtId);
            unsubscribeEnded = adapter.subscribeToVideoEnded(() => {
                if (advanceRequested
                    || loadFailed
                    || !isLatestRequest()
                    || playerAdapterRef.current !== adapter
                    || !autoplayNextPolicy.current.enabled) return;
                const latestVideos = view.videos;
                const index = latestVideos.findIndex(v => v.id === activeVideoId && v.url === activeVideoUrl);
                const next = index >= 0 ? latestVideos[index + 1] : undefined;
                if (!next) return;
                advanceRequested = true;
                setActiveVideoId(next.id, 'video-ended');
            });
            if (isAutoplayRequested() && playerAdapterRef.current === adapter && adapter.isReady()) {
                await adapter.play();
            }
        };

        const currentIframe = iframeRef.current;

        if (!currentActiveVideo || !currentIframe) {
            setIsPlayerReady(true);
            if (!currentActiveVideo && playerAdapterRef.current) {
                // Keep adapter alive – reuse via cueVideoById for the next
                // video selection rather than destroying and recreating.
                void playerAdapterRef.current.pause();
            }
            return cleanupPlayerEffect;
        }

        if (adapterIframeRef.current !== currentIframe && playerAdapterRef.current) {
            playerAdapterRef.current.destroy();
            playerAdapterRef.current = null;
        }
        adapterIframeRef.current = currentIframe;

        const ytId = extractYouTubeId(currentActiveVideo.url);
        if (!ytId) {
            setIsPlayerReady(true);
            reportAdvanceFailure();
            return cleanupPlayerEffect;
        }

        const existingAdapter = playerAdapterRef.current;

        const handleDurationUpdate = async (adapter: YouTubeIframeAdapter, videoId: VideoId) => {
            const guard = renderMutationGuard;
            if (readOnly) return;
            try {
                const duration = await adapter.getDuration();
                if (!guard() || !isLatestRequest()) return;
                // Read from the view's videos (source of truth) instead of videosRef.current
                // which can be stale if an external caller (e.g. URI scheme) updated videos
                const latestVideos = view.videos;
                const latestVideo = latestVideos.find(v => v.id === videoId);
                if (latestVideo && duration > 0 && duration !== latestVideo.durationSec) {
                    const updatedVideos = latestVideos.map(v =>
                        v.id === videoId ? { ...v, durationSec: duration } : v
                    );
                    onUpdateVideos(updatedVideos);
                }
            } catch (err) {
                console.warn('Could not fetch video duration', err);
            }
        };

        const handleLoadFailure = (err: unknown) => {
            if (loadFailed || !isLatestRequest()) return;
            loadFailed = true;
            unsubscribeEnded?.();
            clearPlayerTimeout();
            const code = err instanceof Error ? Number(err.message) : err;
            if (code === 101 || code === 150) {
                new AlertModal(app, EMBEDDING_BLOCKED_TITLE, EMBEDDING_BLOCKED_MESSAGE).open();
            } else {
                console.warn('[YoutnoteView] Failed to load video', err);
                reportAdvanceFailure();
            }
            setIsPlayerReady(true);
        };
        playerErrorHandlerRef.current = handleLoadFailure;

        const loadPlayerVideo = async (adapter: YouTubeIframeAdapter) => {
            try {
                await adapter.loadVideo(ytId);
                if (loadFailed || !isLatestRequest()) return;
                clearPlayerTimeout();
                await restoreAndTrack(adapter, ytId);
                if (loadFailed || !isLatestRequest()) return;
                await handleDurationUpdate(adapter, currentActiveVideo.id);
                if (!loadFailed && isLatestRequest()) setIsPlayerReady(true);
            } catch (err) {
                handleLoadFailure(err);
            }
        };

        if (existingAdapter && existingAdapter.isReady()) {
            console.debug('[YoutnoteView] Loading new video in existing player');

            startPlayerLoadTimeout();
            void loadPlayerVideo(existingAdapter);
        } else {
            if (existingAdapter) {
                console.debug('[YoutnoteView] Existing adapter not ready, destroying before re-creating');
                existingAdapter.destroy();
                playerAdapterRef.current = null;
            }
            console.debug('[YoutnoteView] Creating new player adapter');
            setIsPlayerReady(false);

            const adapter = new YouTubeIframeAdapter(currentIframe, ytId, () => {
                if (isLatestRequest() && !loadFailed) void loadPlayerVideo(adapter);
            }, (errorCode: number) => {
                if (playerAdapterRef.current === adapter) playerErrorHandlerRef.current?.(errorCode);
            });

            playerAdapterRef.current = adapter;
            adapterIframeRef.current = currentIframe;
            startPlayerLoadTimeout();
        }

        return cleanupPlayerEffect;
    }, [activeVideoId, activeVideoUrl]);

    useEffect(() => {
        const memory = playbackMemoryRef.current;
        memory.setEnabled(settings.rememberPlaybackPosition);
        if (!settings.rememberPlaybackPosition) return;
        const loaded = loadedPlayerRef.current;
        if (loaded && loaded.adapter === playerAdapterRef.current && loaded.adapter.isReady()) {
            memory.startTracking(loaded.adapter, loaded.ytId);
        }
    }, [settings.rememberPlaybackPosition]);

    useEffect(() => {
        return () => {
            if (playerAdapterRef.current) {
                playerAdapterRef.current.destroy();
                playerAdapterRef.current = null;
                adapterIframeRef.current = null;
            }
            if (playerTimeoutRef.current) {
                window.clearTimeout(playerTimeoutRef.current);
                playerTimeoutRef.current = null;
            }
        };
    }, []);

    useEffect(() => {
        const adapter = playerAdapterRef.current;
        if (!showTranscript || !hasTranscript || !adapter || !adapter.isReady()) {
            return;
        }

        let isActive = true;
        let lastIndex: number | null = null;

        const updateActiveCaption = (currentTimeSec: number) => {
            const index = findActiveCaptionIndex(activeTranscript, Math.round(currentTimeSec * 1000));
            if (index !== lastIndex) {
                lastIndex = index;
                setActiveTranscriptIndex(index);
            }
        };

        void adapter.getCurrentTime().then(currentTime => {
            if (isActive) {
                updateActiveCaption(currentTime);
            }
        });

        const unsubscribe = adapter.subscribeToTimeUpdates(updateActiveCaption);

        return () => {
            isActive = false;
            unsubscribe();
        };
    }, [showTranscript, hasTranscript, activeTranscript, activeVideoId, isPlayerReady]);

    const seekToTimestamp = useCallback(async (timestampSec: number, selection: 'note' | 'caption') => {
        await seekToSelection(playerAdapterRef.current, timestampSec, selection, settings);
    }, [settings.autoplayOnNoteSelect, settings.autoplayOnCaptionSelect]);

    const handleVideoSelect = useCallback((id: VideoId) => {
        if (id === activeVideoId) return;
        setActiveVideoId(id, 'manual');
    }, [activeVideoId, setActiveVideoId]);

    const handleNoteClick = async (e: React.MouseEvent, noteId: NoteId, timestampSec: number) => {
        // Prevent clicking if we're clicking an action button inside the note
        if ((e.target as HTMLElement).closest('.youtnote-plugin__note-actions') || (e.target as HTMLElement).closest('.youtnote-plugin__timestamp-editor')) return;

        // Toggle expand state
        setExpandedNotes(prev => {
            const next = new Set(prev);
            if (next.has(noteId)) {
                next.delete(noteId);
            } else {
                if (settings.singleExpandMode) {
                    next.clear();
                }
                next.add(noteId);
            }
            return next;
        });
        
        // Set as active note (for highlighting)
        setActiveNoteId(noteId);

        // General notes have no timestamp — do not seek the player
        if (timestampSec === -1) return;

        // Handle video playback - PlayerAdapter.seek() has internal waiting logic
        await seekToTimestamp(timestampSec, 'note');
    };

    const handleNoteSelect = async (noteId: NoteId, timestampSec: number) => {
        // Select note without toggling expand/collapse (used for right-click)
        setActiveNoteId(noteId);

        // General notes have no timestamp — do not seek the player
        if (timestampSec === -1) return;

        // Handle video playback - PlayerAdapter.seek() has internal waiting logic
        await seekToTimestamp(timestampSec, 'note');
    };

    const createEmptyTimestampedNote = async (options?: { dedupeEmpty?: boolean }): Promise<NoteId | null> => {
        const guard = renderMutationGuard;
        if (readOnly || !activeVideoId) return null;

        let currentTime = 0;
        const playerAdapter = playerAdapterRef.current;
        if (playerAdapter && playerAdapter.isReady()) {
            try {
                currentTime = await playerAdapter.getCurrentTime() || 0;
            } catch (err) {
                console.warn("Could not get current time from player adapter", err);
            }
        }
        if (!guard()) return null;

        const timestampSec = Math.floor(currentTime);

        const highlightNote = (noteId: NoteId) => {
            // Clear search so the note is visible
            setSearchQuery('');

            // Scroll to the note — skipped for mobile quick-add where scrolling
            // would push the player and header actions out of view
            if (!(options?.dedupeEmpty && Platform.isMobile)) {
                // Mark as newly created for scroll into view
                setNewlyCreatedNoteId(noteId);
            }

            // Auto-expand the note
            setExpandedNotes(prev => {
                const next = new Set(prev);
                if (settings.singleExpandMode) next.clear();
                next.add(noteId);
                return next;
            });
        };

        if (options?.dedupeEmpty) {
            const persisted = notes.find(n =>
                n.videoId === activeVideoId &&
                n.timestampSec === timestampSec &&
                n.bodyMarkdown.trim() === '' &&
                n.isGeneral !== true
            );
            const last = lastQuickAddNoteRef.current;
            const existingId = persisted?.id
                ?? (last && last.videoId === activeVideoId && last.timestampSec === timestampSec ? last.noteId : null);
            if (existingId) {
                highlightNote(existingId);
                return existingId;
            }
        }

        const newNoteId = crypto.randomUUID() as NoteId;
        const newNote: Note = {
            id: newNoteId,
            videoId: activeVideoId,
            timestampSec,
            bodyMarkdown: '',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        };

        onUpdateNotes([...notes, newNote].sort(compareNotes));
        highlightNote(newNoteId);

        if (options?.dedupeEmpty) {
            lastQuickAddNoteRef.current = { videoId: activeVideoId, timestampSec, noteId: newNoteId };
        }
        return newNoteId;
    };

    const handleAddNote = async () => {
        const newNoteId = await createEmptyTimestampedNote();
        if (!newNoteId) return;

        // Clear any previously selected note
        setActiveNoteId(null);
        setEditingNoteId(newNoteId);
        setEditNoteBody('');
    };

    const handleAddEmptyNote = () => {
        void createEmptyTimestampedNote({ dedupeEmpty: true }).then((newNoteId) => {
            if (!newNoteId) return;
            setActiveNoteId(newNoteId);
            if (Platform.isMobile) {
                showYoutnoteNotice('Empty note added');
            }
        });
    };

    const handleAddGeneralNote = () => {
        if (readOnly || !activeVideoId || !renderMutationGuard()) return;
        // Enforce at most one general note per video
        if (hasGeneralNote) return;

        const newNoteId = crypto.randomUUID() as NoteId;
        const newNote: Note = {
            id: newNoteId,
            videoId: activeVideoId,
            timestampSec: -1,
            bodyMarkdown: '',
            isGeneral: true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        };

        const newNotes = [...notes, newNote].sort(compareNotes);
        onUpdateNotes(newNotes);

        // Clear search so the new note is visible
        setSearchQuery('');

        // Mark as newly created for scroll into view
        setNewlyCreatedNoteId(newNoteId);

        // Clear any previously selected note
        setActiveNoteId(null);

        // Auto-expand the new note
        setExpandedNotes(prev => {
            const next = new Set(prev);
            if (settings.singleExpandMode) next.clear();
            next.add(newNoteId);
            return next;
        });
        setEditingNoteId(newNoteId);
        setEditNoteBody('');
    };

    const scrollVideoListToEnd = (guard: () => boolean) => {
        window.setTimeout(() => {
            if (!guard()) {
                return;
            }
            if (videoListRef.current) {
                videoListRef.current.scrollTop = videoListRef.current.scrollHeight;
            }
        }, 100);
    };

    const showDuplicateVideoAlert = (existingVideo: Video, guard: () => boolean) => {
        new AlertModal(app, "Video duplication", "This video already exists in your list.").open();
        // Select the existing video after alert is dismissed
        window.setTimeout(() => {
            if (!guard()) {
                return;
            }
            setActiveVideoId(existingVideo.id);
            // Scroll to the existing video
            if (videoListRef.current) {
                const videoElements = videoListRef.current.querySelectorAll('.youtnote-plugin__video-item');
                const existingIndex = videos.findIndex(v => v.id === existingVideo.id);
                if (existingIndex !== -1 && videoElements[existingIndex]) {
                    videoElements[existingIndex].scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                }
            }
        }, 100);
        setNewVideoUrl('');
    };

    const addSingleVideo = async (ytId: string, guard: () => boolean) => {
        // Normalize URL to consistent format (strips playlist params, converts shorts/youtu.be)
        const normalizedUrl = normalizeYouTubeUrl(newVideoUrl);
        if (!normalizedUrl) {
            new AlertModal(app, "Invalid URL", "The URL you provided is not a valid YouTube URL.").open();
            return;
        }

        // Check if a video with the same YouTube ID already exists
        const existingVideo = view.videos.find(v => extractYouTubeId(v.url) === ytId);
        if (existingVideo) {
            showDuplicateVideoAlert(existingVideo, guard);
            return;
        }

        try {
            // Fetch metadata using YouTube's oEmbed endpoint (no API key required)
            // This also validates that the video exists
            const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(normalizedUrl)}&format=json`;
            const response = await requestUrl({ url: oembedUrl });

            if (response.status !== 200) {
                throw new Error("Video not found or unavailable");
            }

            interface OEmbedData { title?: string; thumbnail_url?: string; }
            const data = response.json as OEmbedData;
            if (!guard()) return;

            const latestVideos = view.videos;
            const concurrentExisting = latestVideos.find(v => extractYouTubeId(v.url) === ytId);
            if (concurrentExisting) {
                showDuplicateVideoAlert(concurrentExisting, guard);
                return;
            }

            const newVideo: Video = {
                id: crypto.randomUUID() as VideoId,
                url: normalizedUrl,
                title: data.title || `YouTube Video (${ytId})`,
                thumbnail: data.thumbnail_url || `https://img.youtube.com/vi/${ytId}/default.jpg`,
                durationSec: 0 // oEmbed doesn't provide duration, we'd need YouTube Data API for that
            };
            onUpdateVideos([...latestVideos, newVideo]);
            setNewVideoUrl('');

            // Set the newly added video as active
            setActiveVideoId(newVideo.id);

            // Auto-scroll to the newly added video
            scrollVideoListToEnd(guard);
        } catch (error) {
            if (!guard()) {
                return;
            }
            console.error("Error fetching YouTube metadata:", error);
            new AlertModal(app, "Unable to add video", "The video may not exist, be private, be unavailable or be with invalid ID.").open();
        }
    };

    const commitPlaylistEntries = (entries: PlaylistEntry[], guard: () => boolean) => {
        const latestVideos = view.videos;
        const seen = new Set<string>();
        for (const video of latestVideos) {
            const ytId = extractYouTubeId(video.url);
            if (ytId) {
                seen.add(ytId);
            }
        }
        const additions: Video[] = [];
        for (const entry of entries) {
            if (!entry.available || entry.youtubeId === null) {
                continue;
            }
            const youtubeId = extractYouTubeId(entry.youtubeId);
            if (youtubeId === null || seen.has(youtubeId)) {
                continue;
            }
            seen.add(youtubeId);
            additions.push({
                id: crypto.randomUUID() as VideoId,
                url: `https://www.youtube.com/watch?v=${youtubeId}`,
                title: entry.title || `YouTube Video (${youtubeId})`,
                thumbnail: entry.thumbnail ?? `https://img.youtube.com/vi/${youtubeId}/default.jpg`,
                durationSec: entry.durationSec ?? 0,
            });
        }
        if (additions.length === 0) {
            return;
        }
        onUpdateVideos([...latestVideos, ...additions]);
        setNewVideoUrl('');
        setActiveVideoId(additions[0].id);
        scrollVideoListToEnd(guard);
    };

    const handleAddVideoSubmit = async (e: React.SubmitEvent<HTMLFormElement>) => {
        e.preventDefault();
        const guard = renderMutationGuard;
        const liveGuard = () => mountedRef.current && guard();
        if (readOnly || isFetchingMetadata || addVideoBusyRef.current || !guard()) return;

        const trimmedInput = newVideoUrl.trim();
        const ytId = extractYouTubeId(trimmedInput);
        const playlistId = extractYouTubePlaylistId(trimmedInput);
        if (trimmedInput !== '' && !ytId && !playlistId) {
            new AlertModal(app, "Invalid URL", "The URL you provided is not a valid YouTube URL.").open();
            return;
        }

        addVideoBusyRef.current = true;
        setIsFetchingMetadata(true);
        try {
            if (trimmedInput === '' || playlistId) {
                const existingVideoIds = () => {
                    const ids = new Set<string>();
                    for (const video of view.videos) {
                        const videoYtId = extractYouTubeId(video.url);
                        if (videoYtId) {
                            ids.add(videoYtId);
                        }
                    }
                    return ids;
                };
                const source = playlistId === null ? { kind: 'provided' as const } : playlistId;
                const modal = new PlaylistImportModal(
                    app,
                    source,
                    {
                        videoId: trimmedInput === '' ? undefined : (ytId ?? undefined),
                        getExistingVideoIds: existingVideoIds,
                        isValid: () => liveGuard() && !readOnly,
                    },
                );
                playlistImportModalRef.current = modal;
                modal.open();
                const outcome = await modal.result;
                playlistImportModalRef.current = null;
                if (outcome === null || !liveGuard() || readOnly) return;
                if (outcome === 'video') {
                    if (ytId) {
                        await addSingleVideo(ytId, liveGuard);
                    }
                } else {
                    commitPlaylistEntries(outcome, liveGuard);
                }
                return;
            }
            if (ytId) {
                await addSingleVideo(ytId, liveGuard);
            }
        } finally {
            addVideoBusyRef.current = false;
            if (mountedRef.current) {
                setIsFetchingMetadata(false);
            }
        }
    };

    const saveNoteEdit = () => {
        if (readOnly || !renderMutationGuard()) return;
        if (editingNoteId) {
            const newNotes = notes.map(n => n.id === editingNoteId ? { ...n, bodyMarkdown: editNoteBody, updatedAt: new Date().toISOString() } : n)
                .sort((a, b) => a.timestampSec - b.timestampSec);
            onUpdateNotes(newNotes);
            setActiveNoteId(editingNoteId);
            setEditingNoteId(null);
        }
    };

    const handleTimestampChange = (value: string) => {
        setEditTimestampValue(value);
        
        // Validate in real-time if there's actual input
        if (value.trim()) {
            const maxDuration = activeVideo?.durationSec || 0;
            const result = parseTimestampInput(value, maxDuration);
            
            // Show error immediately if validation fails
            if (result.error) {
                setTimestampError(result.error);
            } else {
                setTimestampError(null);
            }
        } else {
            setTimestampError(null);
        }
    };

    const saveTimestampEdit = async (noteId: NoteId) => {
        if (readOnly || !renderMutationGuard()) return;
        if (!editTimestampValue.trim()) {
            setEditingTimestampId(null);
            setTimestampError(null);
            return;
        }

        // Get max duration from active video, default to 0 if not available
        const maxDuration = activeVideo?.durationSec || 0;
        
        // Parse with validation
        const result = parseTimestampInput(editTimestampValue, maxDuration);
        
        // If there's an error, show it and prevent saving until the user fixes it or cancels
        if (result.error) {
            setTimestampError(result.error);
            return;
        }
        
        const newNotes = notes.map(n => n.id === noteId ? { ...n, timestampSec: result.seconds, updatedAt: new Date().toISOString() } : n)
            .sort((a, b) => a.timestampSec - b.timestampSec);
        
        onUpdateNotes(newNotes);
        setEditingTimestampId(null);
        setTimestampError(null);
        
        // Ensure the edited note remains selected after reordering
        setExpandedNotes(prev => {
            const next = new Set(prev);
            if (settings.singleExpandMode) {
                next.clear();
            }
            next.add(noteId);
            return next;
        });
        
        // Set as active note (for highlighting)
        setActiveNoteId(noteId);

        // Seek to the new timestamp in the player
        await seekToTimestamp(result.seconds, 'note');
    };

    const cancelTimestampEdit = () => {
        setEditingTimestampId(null);
        setTimestampError(null);
    };

    const deleteNote = (noteId: NoteId) => {
        if (readOnly || !renderMutationGuard()) return;
        onUpdateNotes(notes.filter(n => n.id !== noteId));
    };

    const deleteVideo = (videoId: VideoId) => {
        if (readOnly || !renderMutationGuard()) return;
        onCancelVideoTasks(videoId);
        const remainingVideos = videos.filter(v => v.id !== videoId);
        onUpdateVideos(remainingVideos);
        if (remainingVideos.length === 0) {
            setShowTranscript(false);
        }
        if (activeVideoId === videoId) {
            setActiveVideoId(remainingVideos.length > 0 ? remainingVideos[0].id : null);
        }
    };

    const handleMergeDuplicateNotes = () => {
        if (readOnly || !activeVideoId || !renderMutationGuard()) return;

        const notesByTimestamp = new Map<number, Note[]>();
        activeVideoTimestampedNotes.forEach(note => {
            const existing = notesByTimestamp.get(note.timestampSec) || [];
            existing.push(note);
            notesByTimestamp.set(note.timestampSec, existing);
        });

        const duplicateGroups: { primary: Note; duplicates: Note[] }[] = [];

        notesByTimestamp.forEach(group => {
            if (group.length <= 1) return;
            const [first, ...rest] = group;
            duplicateGroups.push({ primary: first, duplicates: rest });
        });

        if (!duplicateGroups.length) {
            new AlertModal(
                app,
                'No duplicates',
                'No notes with duplicate timestamps found!'
            ).open();
            return;
        }

        const formattedTimestamps = duplicateGroups
            .map(group => formatSecondsToDisplay(group.primary.timestampSec, activeVideo?.durationSec || 0));
        const timestampSummary = formattedTimestamps.length
            ? `: ${formattedTimestamps.map(ts => `(${ts})`).join(', ')}`
            : '';

        new ConfirmModal(
            app,
            'Merge duplicates?',
            `Found ${duplicateGroups.length} group(s) of notes with duplicate timestamps${timestampSummary}. Do you really want to merge them?`,
            () => {
                if (!renderMutationGuard()) return;
                const now = new Date().toISOString();
                const notesToDelete = new Set<NoteId>();
                const mergedBodies = new Map<NoteId, string>();
                const mergedTargetIds = duplicateGroups.map(group => group.primary.id);

                duplicateGroups.forEach(({ primary, duplicates }) => {
                    const mergedBody = [primary, ...duplicates]
                        .map(n => n.bodyMarkdown)
                        .join('\n\n');
                    mergedBodies.set(primary.id, mergedBody);
                    duplicates.forEach(n => notesToDelete.add(n.id));
                });

                const newNotes = notes
                    .map(note => {
                        if (mergedBodies.has(note.id)) {
                            return { ...note, bodyMarkdown: mergedBodies.get(note.id) || note.bodyMarkdown, updatedAt: now };
                        }
                        return note;
                    })
                    .filter(note => !notesToDelete.has(note.id))
                    .sort((a, b) => a.timestampSec - b.timestampSec);

                onUpdateNotes(newNotes);

                if (mergedTargetIds.length) {
                    const [primaryTarget] = mergedTargetIds;
                    setActiveNoteId(primaryTarget);
                    setExpandedNotes(prev => {
                        if (settings.singleExpandMode) {
                            const next = new Set<NoteId>();
                            next.add(primaryTarget);
                            return next;
                        }
                        const next = new Set(prev);
                        mergedTargetIds.forEach(id => next.add(id));
                        return next;
                    });
                }
                showYoutnoteNotice(`Merged ${mergedTargetIds.length} group(s) of duplicates`, { duration: 2000 });
            },
            'Merge',
            'Cancel',
            'primary'
        ).open();
    };

    const handleFetchTranscript = () => {
        if (readOnly || !activeVideo) return;
        onFetchTranscript(activeVideo.id);
    };

    const handleRefetchTranscript = () => {
        const guard = renderMutationGuard;
        if (readOnly) return;
        new ConfirmModal(
            app,
            'Re-fetch transcript?',
            'This will replace the current transcript, including any edits you made.',
            () => {
                if (!guard() || readOnly) return;
                handleFetchTranscript();
            },
            'Re-fetch',
            'Cancel'
        ).open();
    };

    const handleDeleteTranscript = () => {
        const guard = renderMutationGuard;
        if (readOnly || !activeVideoId || !hasTranscript) return;
        const targetVideoId = activeVideoId;

        new ConfirmModal(
            app,
            'Delete transcript?',
            'Do you really want to delete this transcript and all its captions? Notes created from captions will not be deleted.',
            () => {
                if (!guard()) return;
                onCancelVideoTasks(targetVideoId, 'transcript');
                onUpdateVideos(videosRef.current.map(video => {
                    if (video.id !== targetVideoId) return video;
                    const updatedVideo = { ...video };
                    delete updatedVideo.transcript;
                    return updatedVideo;
                }));
                setActiveTranscriptIndex(null);
                setEditingTranscriptIndex(null);
                setSearchQuery('');
                setFollowTranscriptPlayback(true);
                setCaptionCenterRequest(null);
            },
            'Delete',
            'Cancel'
        ).open();
    };

    const openAIGenerationDialog = (targetVideoId: VideoId) => {
        const guard = renderMutationGuard;
        if (readOnly) return;
        const targetNotes = view.notes.filter(note => note.videoId === targetVideoId);
        new AIGenerationModal(
            app,
            targetNotes.length > 0,
            targetNotes.some(note => note.isGeneral === true || note.timestampSec === -1),
            (dialogOptions) => {
                if (!guard() || readOnly) return;
                onGenerateAINotes(targetVideoId, dialogOptions);
            }
        ).open();
    };

    const handleGenerateAINotes = () => {
        if (readOnly) return;
        const setupError = getAINoteGenerationSetupError(
            settings.ai,
            name => app.secretStorage.getSecret(name) ?? null,
        );
        if (setupError) {
            showAISetupModal(
                app,
                setupError.kind === 'missing-key' ? MISSING_AI_API_KEY_MESSAGE : setupError.message,
                onOpenAISettings,
            );
            return;
        }
        const video = activeVideo;
        if (!video) return;
        const transcript = video.transcript ?? [];
        if (transcript.length === 0) {
            const guard = renderMutationGuard;
            new ConfirmModal(
                app,
                'Fetch transcript first?',
                'AI note generation needs a transcript. The transcript will be fetched in the background before notes are generated.',
                () => {
                    if (!guard() || readOnly) return;
                    openAIGenerationDialog(video.id);
                },
                'Continue',
                'Cancel',
                'primary'
            ).open();
            return;
        }
        openAIGenerationDialog(video.id);
    };

    const handleTranscriptSeek = useCallback((index: number, startMs: number) => {
        setActiveTranscriptIndex(index);
        void seekToTimestamp(startMs / 1000, 'caption');
    }, [seekToTimestamp]);

    const handleCopyCaption = useCallback(async (entry: TranscriptEntry, displayTimestamp: string) => {
        try {
            await navigator.clipboard.writeText(`${displayTimestamp} ${entry.text}`);
            showYoutnoteNotice('Caption copied to the clipboard!', { duration: 2000 });
        } catch (err) {
            console.error('Failed to copy caption:', err);
            showYoutnoteNotice('Failed to copy caption!', { severity: 'error' });
        }
    }, []);

    const handleCopyCaptionClick = useCallback((entry: TranscriptEntry, displayTimestamp: string) => {
        void handleCopyCaption(entry, displayTimestamp);
    }, [handleCopyCaption]);

    const handleCreateNoteFromCaption = useCallback((entry: TranscriptEntry, displayTimestamp: string) => {
        if (readOnly || !activeVideoId || !renderMutationGuard()) return;

        const newNoteId = crypto.randomUUID() as NoteId;
        const newNote: Note = {
            id: newNoteId,
            videoId: activeVideoId,
            timestampSec: Math.floor(entry.startMs / 1000),
            bodyMarkdown: entry.text,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
        };

        onUpdateNotes([...notes, newNote].sort(compareNotes));
        showYoutnoteNotice(`Note created from timestamp ${displayTimestamp}`, { duration: 2000 });

        if (settings.switchToNotesAfterTranscriptNote) {
            setShowTranscript(false);
            setSearchQuery('');
            setNewlyCreatedNoteId(newNoteId);
            setActiveNoteId(newNoteId);
            setExpandedNotes(prev => {
                const next = new Set(prev);
                if (settings.singleExpandMode) {
                    next.clear();
                }
                next.add(newNoteId);
                return next;
            });
        }
    }, [activeVideoId, notes, onUpdateNotes, readOnly, renderMutationGuard, settings.switchToNotesAfterTranscriptNote, settings.singleExpandMode]);

    const handleSaveTranscriptEdit = useCallback((index: number, rawText: string) => {
        if (readOnly || !renderMutationGuard()) {
            setEditingTranscriptIndex(null);
            return;
        }
        const text = rawText.replace(/\s+/g, ' ').trim();
        const current = activeTranscript[index];
        if (!text || !current || text === current.text) {
            setEditingTranscriptIndex(null);
            return;
        }
        onUpdateVideos(view.videos.map(v =>
            v.id === activeVideoId && v.transcript
                ? { ...v, transcript: v.transcript.map((e, i) => (i === index ? { ...e, text } : e)) }
                : v
        ));
        setEditingTranscriptIndex(null);
    }, [activeTranscript, activeVideoId, onUpdateVideos, readOnly, renderMutationGuard, view]);

    const handleCancelTranscriptEdit = useCallback(() => setEditingTranscriptIndex(null), []);

    const centerTranscriptCaption = useCallback((index: number, behavior: ScrollBehavior) => {
        const list = transcriptListRef.current;
        if (!list) return;
        const row = list.querySelector<HTMLElement>(`[data-caption-index="${index}"]`);
        if (!row) return;

        if (list.scrollHeight > list.clientHeight + 1) {
            const listRect = list.getBoundingClientRect();
            const rowRect = row.getBoundingClientRect();
            const top = list.scrollTop + (rowRect.top - listRect.top) - (list.clientHeight - rowRect.height) / 2;
            list.scrollTo({ top, behavior });
        } else {
            row.scrollIntoView({ block: 'center', behavior });
        }
    }, []);

    useEffect(() => {
        if (!showTranscript || searchQuery.trim() !== '') return;

        if (captionCenterRequest !== null) {
            centerTranscriptCaption(captionCenterRequest, 'instant');
            setCaptionCenterRequest(null);
            return;
        }

        if (!settings.autoScrollTranscript || !followTranscriptPlayback || activeTranscriptIndex === null) return;
        centerTranscriptCaption(activeTranscriptIndex, 'instant');
    }, [
        showTranscript,
        searchQuery,
        captionCenterRequest,
        settings.autoScrollTranscript,
        followTranscriptPlayback,
        activeTranscriptIndex,
        centerTranscriptCaption,
    ]);

    const handleTranscriptManualScroll = useCallback(() => {
        setFollowTranscriptPlayback(false);
    }, []);

    const updateTranscriptScrollTopVisibility = useCallback(() => {
        if (!isMobile || !showTranscript || !hasTranscript || filteredTranscript.length === 0 || isFetchingTranscript) {
            setShowTranscriptScrollTop(false);
            return;
        }
        const container = containerRef.current;
        const header = transcriptHeaderRef.current;
        if (!container || !header) {
            setShowTranscriptScrollTop(false);
            return;
        }
        const containerRect = container.getBoundingClientRect();
        const headerRect = header.getBoundingClientRect();
        const stickyObstruction = settings.pinOnPhone
            ? container.querySelector('.youtnote-plugin__player-container')?.getBoundingClientRect().height ?? 0
            : 0;
        setShowTranscriptScrollTop(
            container.scrollTop > 0 && headerRect.bottom < containerRect.top + stickyObstruction
        );
    }, [isMobile, showTranscript, hasTranscript, filteredTranscript.length, isFetchingTranscript, settings.pinOnPhone]);

    const handleContainerScroll = useCallback(() => {
        const container = containerRef.current;
        if (Platform.isPhone && container && settings.followMobileFullscreen) {
            app.mobileNavbar?.onScroll?.(container, container.scrollTop);
        }
        updateTranscriptScrollTopVisibility();
    }, [app, settings.followMobileFullscreen, updateTranscriptScrollTopVisibility]);

    useEffect(() => {
        updateTranscriptScrollTopVisibility();
        const container = containerRef.current;
        const win = container?.ownerDocument?.defaultView;
        if (!win) return;
        win.addEventListener('resize', updateTranscriptScrollTopVisibility);
        return () => win.removeEventListener('resize', updateTranscriptScrollTopVisibility);
    }, [updateTranscriptScrollTopVisibility, activeVideoId, editingTranscriptIndex]);

    const handleTranscriptScrollTop = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
        if (!transcriptScrollTopButton.acceptClick(event)) return;
        handleTranscriptManualScroll();
        const container = containerRef.current;
        const header = transcriptHeaderRef.current;
        if (!container || !header) {
            setShowTranscriptScrollTop(false);
            return;
        }
        const containerRect = container.getBoundingClientRect();
        const headerRect = header.getBoundingClientRect();
        const stickyObstruction = settings.pinOnPhone
            ? container.querySelector('.youtnote-plugin__player-container')?.getBoundingClientRect().height ?? 0
            : 0;
        const top = Math.max(0, container.scrollTop + headerRect.top - containerRect.top - stickyObstruction - 20);
        container.scrollTo({ top, behavior: 'instant' });
        setShowTranscriptScrollTop(false);
    }, [handleTranscriptManualScroll, settings.pinOnPhone, transcriptScrollTopButton.acceptClick]);

    const handleSyncTranscriptPlayback = useCallback(async () => {
        let index = activeTranscriptIndex;
        const adapter = playerAdapterRef.current;
        if (adapter && adapter.isReady()) {
            try {
                const currentTime = await adapter.getCurrentTime();
                index = findActiveCaptionIndex(activeTranscript, Math.round(currentTime * 1000));
                setActiveTranscriptIndex(index);
            } catch (err) {
                console.warn('Could not get current time from player adapter', err);
            }
        }
        setSearchQuery('');
        setFollowTranscriptPlayback(true);
        setCaptionCenterRequest(index);
    }, [activeTranscript, activeTranscriptIndex]);

    const handleTranscriptFloatingSync = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
        if (!transcriptSyncFloatingButton.acceptClick(event)) return;
        void handleSyncTranscriptPlayback();
    }, [handleSyncTranscriptPlayback, transcriptSyncFloatingButton.acceptClick]);

    // Resize handlers
    const handleMouseDown = (e: React.MouseEvent) => {
        e.preventDefault();
        setIsResizing(true);
    };

    useEffect(() => {
        const handleMouseMove = (e: MouseEvent) => {
            if (!isResizing || !containerRef.current) return;

            const container = containerRef.current;
            const containerRect = container.getBoundingClientRect();
            const containerWidth = containerRect.width;
            const mouseX = e.clientX - containerRect.left;
            
            let newLeftWidth = (mouseX / containerWidth) * 100;
            
            // Apply constraints
            newLeftWidth = Math.max(MIN_LEFT_WIDTH, Math.min(100 - MIN_RIGHT_WIDTH, newLeftWidth));
            
            setLeftPaneWidth(newLeftWidth);
        };

        const handleMouseUp = () => {
            if (isResizing) {
                setIsResizing(false);
                void app.saveLocalStorage(paneWidthStorageKey, leftPaneWidthRef.current.toString());
            }
        };

        if (isResizing) {
           activeDocument.addEventListener('mousemove', handleMouseMove);
           activeDocument.addEventListener('mouseup', handleMouseUp);
        }

        return () => {
           activeDocument.removeEventListener('mousemove', handleMouseMove);
           activeDocument.removeEventListener('mouseup', handleMouseUp);
        };
    }, [app, isResizing, paneWidthStorageKey]);

    const aiGenerateButton = (
        <button
            ref={(el) => {
                if (el) {
                    el.empty();
                    setIcon(el, 'bot');
                }
            }}
            className="youtnote-plugin__small-btn"
            onClick={handleGenerateAINotes}
            disabled={readOnly || isFetchingTranscript}
            aria-label="Generate notes with AI"
        />
    );

    const playerSection = (
        <div className="youtnote-plugin__player-container">
            <iframe
                ref={iframeRef}
                className={classNames('youtnote-plugin__iframe', {
                    'youtnote-plugin__iframe-hidden': !activeVideo,
                })}
                allow="autoplay; encrypted-media; fullscreen"
                referrerPolicy="strict-origin-when-cross-origin"
            />
            {!activeVideo && (
                <div className="youtnote-plugin__empty-state">
                    {videos.length === 0 ? "Add a video to get started" : "Select a video"}
                </div>
            )}
            {activeVideo && !isPlayerReady && (
                <div className="youtnote-plugin__loading-container">
                    <div className="youtnote-plugin__dot-pulse"></div>
                    <div className="youtnote-plugin__loading-text">Loading video player...</div>
                </div>
            )}
        </div>
    );

    const noteStats = !showTranscript && settings.showNoteStats && activeVideoNotes.length > 0 ? (
        <div className="youtnote-plugin__note-stats">Total words: <span className="youtnote-plugin__note-stats-words">{activeVideoStats.words}</span>{' • '}Total characters: <span className="youtnote-plugin__note-stats-characters">{activeVideoStats.characters}</span></div>
    ) : null;

    const readOnlyBanner = readOnly && canConvert ? (
        <div className="youtnote-plugin__readonly-banner" role="status">
            <span className="youtnote-plugin__readonly-banner-text">
                Read-only: this file still uses the legacy format. Convert to v2 to edit.
            </span>
            <button
                className="youtnote-plugin__readonly-banner-convert-button mod-cta"
                onClick={onRequestConversion}
                disabled={conversionPending}
            >
                See options
            </button>
        </div>
    ) : null;

    return (
        <>
            {!Platform.isPhone && readOnlyBanner}
            <div
                ref={containerRef}
                onScroll={handleContainerScroll}
                className={classNames('youtnote-plugin__plugin-container', {
                    'youtnote-plugin__iframe-sticky': isStickyEnabled,
                    'youtnote-plugin__is-resizing': isResizing,
                    'youtnote-plugin__disabled': !isPlayerReady,
                })}
            >
            {Platform.isPhone && readOnlyBanner}
            {/* On mobile, player is hoisted out of video-pane as a stable direct flex child
               of plugin-container. This keeps its tree position constant so toggling
               isStickyEnabled never causes the iframe to remount/reload. It also makes
               position:sticky span the full scroll height without needing display:contents. */}
            {isMobile && playerSection}

            {/* Left Pane / Top Column */}
            <div
                className="youtnote-plugin__video-pane"
                style={isMobile ? undefined : { width: `${leftPaneWidth}%` }}
            >
                {!isMobile && playerSection}
                
                <div className="youtnote-plugin__video-list-header">
                    <div className="youtnote-plugin__video-list-header-content">
                        Videos: <span>{videos.length}</span>
                    </div>
                    {videos.length > 0 && (notes.length > 0 || videos.some(video => (video.transcript?.length ?? 0) > 0)) && (
                        <button
                            ref={exportAllButtonRef}
                            className="youtnote-plugin__small-btn youtnote-plugin__export-btn"
                            onClick={() => { void onExportAllVideos(); }}
                            aria-label="Export all videos as Markdown"
                        />
                    )}
                </div>
                <div className="youtnote-plugin__video-list" ref={videoListRef}>
                    {videos.map(v => (
                        <VideoListItem
                            key={v.id}
                            app={app}
                            video={v}
                            isActive={activeVideoId === v.id}
                            readOnly={readOnly}
                            onSelect={handleVideoSelect}
                            onDelete={deleteVideo}
                        />
                    ))}
                </div>
                
                {!readOnly && (
                <form className="youtnote-plugin__add-video-form" onSubmit={(e) => { void handleAddVideoSubmit(e); }}>
                    <input 
                        type="url" 
                        className="youtnote-plugin__add-video-input" 
                        placeholder="YouTube video or playlist URL..." 
                        value={newVideoUrl}
                        onChange={(e) => setNewVideoUrl(e.target.value)}
                        disabled={isFetchingMetadata}
                    />
                    <button
                        ref={(el) => {
                            if (el) {
                                el.empty();
                                setIcon(el, isFetchingMetadata? 'hourglass': 'plus')
                            }
                        }}
                        type="submit"
                        className="youtnote-plugin__add-btn youtnote-plugin__add-video-submit"
                        aria-label={newVideoUrl.trim() === '' ? 'Add multiple videos' : 'Add video or playlist'}
                        disabled={isFetchingMetadata}
                    >
                    </button>
                </form>
                )}
            </div>

            {/* Resize Handle */}
            <div 
                className="youtnote-plugin__resize-handle"
                onMouseDown={handleMouseDown}
            >
                <div className="youtnote-plugin__resize-handle-line" />
            </div>

            {/* Right Pane / Bottom Column */}
            <div 
                className="youtnote-plugin__notes-pane"
                style={isMobile ? undefined : { width: `${100 - leftPaneWidth}%` }}
            >
                <div className="youtnote-plugin__note-list-header" ref={transcriptHeaderRef}>
                    <div className="youtnote-plugin__note-list-header-row">
                        <div className="youtnote-plugin__note-list-header-content">
                            {showTranscript ? (
                                <>Transcript: <span>{activeTranscript.length}</span></>
                            ) : (
                                <>
                                    Notes: <span className="youtnote-plugin__note-count">{activeVideoNotes.length}</span>
                                    {!isMobile && noteStats && <>{' • '}{noteStats}</>}
                                </>
                            )}
                        </div>
                        {activeVideoId && (
                            <div className="youtnote-plugin__note-list-header-actions">
                                <div className="youtnote-plugin__note-list-action-btns-container">
                                    {showTranscript ? (
                                        <>
                                            <button
                                                ref={(el) => {
                                                    if (el) {
                                                        el.empty();
                                                        setIcon(el, 'arrow-left');
                                                    }
                                                }}
                                                className="youtnote-plugin__small-btn"
                                                onClick={() => setShowTranscript(false)}
                                                aria-label="Back to notes"
                                            />
                                            {hasTranscript && !readOnly && (
                                                <button
                                                    ref={(el) => {
                                                        if (el) {
                                                            el.empty();
                                                            setIcon(el, 'list-restart');
                                                        }
                                                    }}
                                                    className="youtnote-plugin__small-btn"
                                                    onClick={handleRefetchTranscript}
                                                    disabled={isFetchingTranscript}
                                                    aria-label="Re-fetch transcript from YouTube"
                                                />
                                            )}
                                            {hasTranscript && !readOnly && (
                                                <button
                                                    ref={(el) => {
                                                        if (el) {
                                                            el.empty();
                                                            setIcon(el, 'trash');
                                                        }
                                                    }}
                                                    className="youtnote-plugin__small-btn"
                                                    onClick={handleDeleteTranscript}
                                                    disabled={isFetchingTranscript}
                                                    aria-label="Delete transcript"
                                                />
                                            )}
                                            {hasTranscript && (
                                                <button
                                                    ref={transcriptSyncButtonRef}
                                                    className={classNames('youtnote-plugin__small-btn youtnote-plugin__transcript-sync-btn', {
                                                        'youtnote-plugin__active': isTranscriptFollowing,
                                                    })}
                                                    onClick={() => { void handleSyncTranscriptPlayback(); }}
                                                    aria-pressed={isTranscriptFollowing}
                                                    aria-label={isTranscriptFollowing ? 'Following playback' : 'Sync transcript with playback'}
                                                />
                                            )}
                                            {aiGenerateButton}
                                        </>
                                    ) : (
                                        <>
                                            <button
                                                ref={(el) => {
                                                    if (el) {
                                                        el.empty();
                                                        setIcon(el, 'captions');
                                                    }
                                                }}
                                                className="youtnote-plugin__small-btn"
                                                onClick={() => setShowTranscript(true)}
                                                aria-label="Show transcript"
                                            />
                                            {aiGenerateButton}
                                            {!readOnly && (
                                            <button
                                                ref={(el) => {
                                                    if (el) {
                                                        el.empty();
                                                        setIcon(el, 'file');
                                                    }
                                                }}
                                                className="youtnote-plugin__small-btn"
                                                onClick={handleAddEmptyNote}
                                                aria-label="Add empty note at current time"
                                            />
                                            )}
                                            {!readOnly && (
                                            <button
                                                ref={addGeneralNoteButtonRef}
                                                className="youtnote-plugin__small-btn"
                                                onClick={handleAddGeneralNote}
                                                disabled={hasGeneralNote}
                                                aria-label="Add general note"
                                            />
                                            )}
                                            {activeVideoTimestampedNotes.length >= 2 && !readOnly && (
                                                <button
                                                    ref={mergeNotesButtonRef}
                                                    className="youtnote-plugin__small-btn"
                                                    onClick={handleMergeDuplicateNotes}
                                                    aria-label="Merge notes with the same timestamp"
                                                />
                                            )}
                                            {(activeVideoNotes.length > 0 || hasTranscript) && (
                                                <button
                                                    ref={exportButtonRef}
                                                    className="youtnote-plugin__small-btn youtnote-plugin__export-btn"
                                                    onClick={() => { void onExportSingleVideo(activeVideoId); }}
                                                    aria-label="Export selected video as Markdown"
                                                />
                                            )}
                                        </>
                                    )}
                                </div>
                            </div>
                        )}
                    </div>
                    {isMobile && noteStats}
                    {activeVideoId && ((!showTranscript && activeVideoNotes.length > 0) || (showTranscript && hasTranscript)) && (
                        <div className="youtnote-plugin__note-search-container">
                            <input
                                className="youtnote-plugin__note-search-input"
                                placeholder={showTranscript ? 'Search transcript...' : 'Search notes...'}
                                value={searchQuery}
                                onChange={(e) => setSearchQuery(e.target.value)}
                                onKeyDown={(e) => {
                                    // Prevent editor shortcuts from being hijacked
                                    e.stopPropagation();
                                }}
                                aria-label={showTranscript ? 'Search transcript' : 'Search notes'}
                            />
                            {searchQuery && (
                                <button
                                    ref={(el) => {
                                        if (el) {
                                            el.empty();
                                            setIcon(el, 'x');
                                        }
                                    }}
                                    className="clickable-icon youtnote-plugin__note-search-clear"
                                    onClick={() => setSearchQuery('')}
                                    aria-label="Clear search"
                                />
                            )}
                        </div>
                    )}
                </div>
                {showTranscript ? (
                    <div
                        ref={transcriptListRef}
                        className="youtnote-plugin__transcript-list"
                        onWheel={handleTranscriptManualScroll}
                        onTouchMove={handleTranscriptManualScroll}
                        onPointerDown={(e) => {
                            if (e.target === e.currentTarget) {
                                handleTranscriptManualScroll();
                            }
                        }}
                    >
                        {isFetchingTranscript ? (
                            <div className="youtnote-plugin__transcript-empty">
                                <div className="youtnote-plugin__dot-pulse" />
                                <div className="youtnote-plugin__loading-text">Fetching transcript...</div>
                            </div>
                        ) : !hasTranscript ? (
                            <div className="youtnote-plugin__transcript-empty">
                                <div>No transcript fetched for this video yet.</div>
                                {!readOnly && (
                                <button
                                    className="mod-cta"
                                    onClick={handleFetchTranscript}
                                >
                                    Fetch transcript
                                </button>
                                )}
                            </div>
                        ) : filteredTranscript.length === 0 ? (
                            <div className="youtnote-plugin__transcript-empty">
                                No captions match your search.
                            </div>
                        ) : (
                            filteredTranscript.map(item => (
                                <TranscriptListItem
                                    key={item.index}
                                    entry={item.entry}
                                    index={item.index}
                                    displayTimestamp={item.display}
                                    isActive={activeTranscriptIndex === item.index}
                                    isEditing={!readOnly && editingTranscriptIndex === item.index}
                                    readOnly={readOnly}
                                    onSeek={handleTranscriptSeek}
                                    onCopy={handleCopyCaptionClick}
                                    onCreateNote={handleCreateNoteFromCaption}
                                    onStartEdit={setEditingTranscriptIndex}
                                    onSaveEdit={handleSaveTranscriptEdit}
                                    onCancelEdit={handleCancelTranscriptEdit}
                                />
                            ))
                        )}
                    </div>
                ) : (
                <div className="youtnote-plugin__notes-list">
                    {filteredVideoNotes.map(note => (
                        <div
                            key={note.id}
                            ref={note.id === newlyCreatedNoteId ? (el: HTMLDivElement | null) => {
                                if (el) {
                                    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                                    setNewlyCreatedNoteId(null);
                                }
                            } : undefined}
                        >
                            <NoteListItem
                                app={app}
                                view={view}
                                note={note}
                                video={activeVideo ?? null}
                            isExpanded={expandedNotes.has(note.id)}
                            isActive={activeNoteId === note.id}
                            isEditing={!readOnly && editingNoteId === note.id}
                            readOnly={readOnly}
                            editingTimestampId={editingTimestampId}
                            editTimestampValue={editTimestampValue}
                            timestampError={timestampError}
                            editNoteBody={editNoteBody}
                            maxDuration={activeVideo?.durationSec || 0}
                            newLineTrigger={settings.newLineTrigger}
                            isGeneral={note.isGeneral === true || note.timestampSec === -1}
                            onToggleExpand={(e, noteId, ts) => { void handleNoteClick(e, noteId, ts); }}
                            onSelect={(noteId, ts) => { void handleNoteSelect(noteId, ts); }}
                            onStartEdit={(noteId, body) => { setEditingNoteId(noteId); setEditNoteBody(body); }}
                            onSaveEdit={saveNoteEdit}
                            onBodyChange={setEditNoteBody}
                            onStartTimestampEdit={(noteId, value) => { setEditingTimestampId(noteId); setEditTimestampValue(value); }}
                            onSaveTimestampEdit={(noteId) => { void saveTimestampEdit(noteId); }}
                            onCancelTimestampEdit={cancelTimestampEdit}
                            onTimestampChange={handleTimestampChange}
                            onDelete={deleteNote}
                        />
                        </div>
                    ))}
                </div>
                )}
                {!showTranscript && !readOnly && (
                <button
                    ref={(el) => {
                        if (el) {
                            el.empty();
                            setIcon(el, 'plus');
                        }
                    }}
                    className="youtnote-plugin__add-btn youtnote-plugin__add-note-btn"
                    onClick={() => { void handleAddNote(); }}
                    aria-label="Add note"
                >
                </button>
                )}
            </div>
            </div>
            {isMobile && showTranscript && hasTranscript && filteredTranscript.length > 0 && !isFetchingTranscript && editingTranscriptIndex === null && showTranscriptScrollTop && (
                <div className="youtnote-plugin__transcript-floating-actions">
                    <button
                        type="button"
                        ref={transcriptSyncFloatingButton.setButtonRef}
                        className="youtnote-plugin__transcript-floating-btn youtnote-plugin__transcript-floating-sync-btn"
                        onClick={handleTranscriptFloatingSync}
                        onPointerDown={transcriptSyncFloatingButton.onPointerDown}
                        onPointerCancel={transcriptSyncFloatingButton.onPointerCancel}
                        onPointerLeave={transcriptSyncFloatingButton.onPointerLeave}
                        aria-pressed={isTranscriptFollowing}
                        aria-label={isTranscriptFollowing ? 'Following playback' : 'Sync transcript with playback'}
                    />
                    <button
                        type="button"
                        ref={transcriptScrollTopButton.setButtonRef}
                        className="youtnote-plugin__transcript-floating-btn youtnote-plugin__transcript-scroll-top-btn"
                        onClick={handleTranscriptScrollTop}
                        onPointerDown={transcriptScrollTopButton.onPointerDown}
                        onPointerCancel={transcriptScrollTopButton.onPointerCancel}
                        onPointerLeave={transcriptScrollTopButton.onPointerLeave}
                        aria-label="Back to captions header"
                    />
                </div>
            )}
        </>
    );
};