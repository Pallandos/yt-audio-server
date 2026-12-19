export interface Track {
  videoId: string;
  title: string;
  artists: string[];
  album?: string | null;
  duration: number;
  thumbnail?: string | null;
}

export interface PlayerState {
  queue: Track[];
  currentIndex: number;
  isPlaying: boolean;
  updatedAt: string;
}

export interface PersistedState {
  queue: Track[];
  currentIndex: number;
}
