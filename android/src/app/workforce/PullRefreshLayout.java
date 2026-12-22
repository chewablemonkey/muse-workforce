package app.workforce;

import android.animation.ValueAnimator;
import android.content.Context;
import android.content.res.ColorStateList;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.widget.FrameLayout;
import android.widget.ProgressBar;

/**
 * Pull-to-refresh container for the dashboard WebView (v0.6).
 *
 * The brief calls for a SwipeRefreshLayout, but that widget lives in
 * AndroidX, which this no-Gradle build (framework android.jar only)
 * does not have — so this is a small framework-only equivalent with the
 * same behaviour: with the child scrolled to the top, dragging down
 * pulls the child with the finger (at half rate, capped); releasing
 * past the threshold fires the refresh listener and holds the child
 * down with an accent-tinted spinner pill showing at the top until
 * setRefreshing(false) is called (the activity calls it when the page
 * finishes loading or errors).
 *
 * Touch model: onInterceptTouchEvent watches for a mostly-vertical
 * downward drag starting while the child is at scroll top and steals
 * the stream at that point; onTouchEvent then tracks the pull. The
 * child receives a CANCEL for the stolen stream, which WebView
 * tolerates fine (it is the standard container pattern).
 */
public class PullRefreshLayout extends FrameLayout {

    public interface OnRefreshListener {
        void onRefresh();
    }

    private final int touchSlop;
    private final int thresholdPx;
    private final int maxPullPx;
    private final int holdPx;
    private final int pillSizePx;

    private View child;
    private final FrameLayout pill;
    private final ProgressBar spinner;

    private float downX;
    private float downY;
    private boolean dragging;
    private boolean refreshing;
    private float pull;
    private ValueAnimator animator;
    private OnRefreshListener listener;

    public PullRefreshLayout(Context c) {
        super(c);
        touchSlop = ViewConfiguration.get(c).getScaledTouchSlop();
        thresholdPx = Ui.dp(c, 72);
        maxPullPx = Ui.dp(c, 132);
        holdPx = Ui.dp(c, 54);
        pillSizePx = Ui.dp(c, 40);

        pill = new FrameLayout(c);
        pill.setBackground(Ui.glass(c, 20));
        pill.setElevation(Ui.dp(c, 6));
        spinner = new ProgressBar(c, null, android.R.attr.progressBarStyleSmall);
        spinner.setIndeterminate(true);
        spinner.setIndeterminateTintList(ColorStateList.valueOf(Ui.ACCENT));
        int sp = Ui.dp(c, 22);
        pill.addView(spinner, new FrameLayout.LayoutParams(sp, sp, Gravity.CENTER));
        pill.setVisibility(GONE);
        pill.setClickable(false);
    }

    /** Adds the scrollable content under the indicator pill. */
    public void wrap(View content) {
        child = content;
        addView(content, 0, new FrameLayout.LayoutParams(
                LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
        FrameLayout.LayoutParams pp = new FrameLayout.LayoutParams(pillSizePx, pillSizePx);
        pp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        pp.topMargin = Ui.dp(getContext(), 10);
        addView(pill, pp);
    }

    public void setOnRefreshListener(OnRefreshListener l) {
        listener = l;
    }

    public boolean isRefreshing() {
        return refreshing;
    }

    /** Called by the owner when the refresh completes or fails. */
    public void setRefreshing(boolean on) {
        if (on == refreshing) {
            return;
        }
        refreshing = on;
        if (!on) {
            animatePullTo(0);
        }
    }

    @Override
    public boolean onInterceptTouchEvent(MotionEvent e) {
        if (refreshing || child == null) {
            return false;
        }
        switch (e.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                downX = e.getX();
                downY = e.getY();
                dragging = false;
                break;
            case MotionEvent.ACTION_MOVE:
                if (child.getScrollY() > 0) {
                    break;
                }
                float dy = e.getY() - downY;
                float dx = e.getX() - downX;
                if (dy > touchSlop && dy > Math.abs(dx) * 1.5f) {
                    dragging = true;
                    return true;
                }
                break;
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL:
                dragging = false;
                break;
            default:
                break;
        }
        return false;
    }

    @Override
    public boolean onTouchEvent(MotionEvent e) {
        if (child == null) {
            return false;
        }
        switch (e.getActionMasked()) {
            case MotionEvent.ACTION_MOVE:
                if (!dragging) {
                    return false;
                }
                float raw = e.getY() - downY;
                if (raw < 0) {
                    raw = 0;
                }
                setPull(Math.min(raw * 0.5f, maxPullPx));
                return true;
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL:
                if (!dragging) {
                    return false;
                }
                dragging = false;
                if (pull >= thresholdPx && !refreshing) {
                    refreshing = true;
                    animatePullTo(holdPx);
                    if (listener != null) {
                        listener.onRefresh();
                    }
                } else {
                    animatePullTo(0);
                }
                return true;
            default:
                return dragging;
        }
    }

    private void setPull(float p) {
        pull = p;
        if (child != null) {
            child.setTranslationY(p);
        }
        if (refreshing) {
            pill.setVisibility(VISIBLE);
            pill.setAlpha(1f);
            pill.setTranslationY(p - holdPx);
        } else if (p > 2) {
            pill.setVisibility(VISIBLE);
            pill.setAlpha(Math.min(1f, p / (float) thresholdPx));
            pill.setTranslationY(p - holdPx);
        } else {
            pill.setVisibility(GONE);
        }
    }

    private void animatePullTo(final float target) {
        if (animator != null) {
            animator.cancel();
        }
        animator = ValueAnimator.ofFloat(pull, target);
        animator.setDuration(180);
        animator.addUpdateListener(new ValueAnimator.AnimatorUpdateListener() {
            @Override
            public void onAnimationUpdate(ValueAnimator a) {
                setPull((Float) a.getAnimatedValue());
            }
        });
        animator.start();
    }
}
